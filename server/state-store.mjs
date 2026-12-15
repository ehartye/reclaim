import { randomUUID } from "node:crypto";
import * as fsPromises from "node:fs/promises";
import path from "node:path";
import { defaults } from "./scanner.mjs";
import { normalizeRoots } from "./project-discovery.mjs";
import { loadRoutinePresets } from "./routine-presets.mjs";
import { loadRoutineSummaries } from "./routine-summaries.mjs";

const MAX_STATE_BYTES = 64 * 1024 * 1024;

const RETIRED_TOP_LEVEL_KEYS = new Set(["reviews"]);
const KNOWN_TOP_LEVEL_KEYS = new Set([
  "schemaVersion",
  "settings",
  "scans",
  "cleanups",
  "routines",
  "routineSummaries",
  "lastError",
  "recoveryAcknowledgedSessionId",
  "recoveryAcknowledgedCleanups",
]);

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function stateError(message, code = "RECOVERY_REQUIRED", extra = {}) {
  return Object.assign(new Error(message), { code, status: 500, ...extra });
}

export function validateSettings(input) {
  if (!isPlainObject(input)) {
    throw new Error("Settings must be an object.");
  }
  const out = {};
  if (input.developmentRoots !== undefined) {
    out.developmentRoots = normalizeRoots(input.developmentRoots);
  }
  if (input.folderMinBytes !== undefined) {
    if (
      !Number.isSafeInteger(input.folderMinBytes) ||
      input.folderMinBytes < 0 ||
      input.folderMinBytes > 1024 ** 5
    ) {
      throw new Error("Invalid folderMinBytes.");
    }
    out.folderMinBytes = input.folderMinBytes;
  }
  if (input.skipCloud !== undefined) {
    if (typeof input.skipCloud !== "boolean") {
      throw new Error("Invalid skipCloud.");
    }
    out.skipCloud = input.skipCloud;
  }
  if (input.exclusions !== undefined) {
    if (
      !Array.isArray(input.exclusions) ||
      input.exclusions.length > 100 ||
      input.exclusions.some(
        (e) => typeof e !== "string" || !e.trim() || e.length > 1000,
      )
    ) {
      throw new Error(
        "Use up to 100 folder names or absolute paths for exclusions.",
      );
    }
    out.exclusions = input.exclusions.map((e) => e.trim());
  }
  return out;
}

export function isStateTempName(name) {
  return (
    /^state(?:\.[0-9a-f-]+)?\.tmp$/i.test(name) ||
    /^state\.previous(?:\.[0-9a-f-]+)?\.tmp$/i.test(name)
  );
}

export function isLifecycleTempName(name) {
  return /^owner-lifecycle(?:\.[0-9a-f-]+)?\.tmp$/i.test(name);
}

export function validateStatePayload(stored) {
  if (!isPlainObject(stored)) {
    return {
      ok: false,
      classification: "invalid",
      reason: "Saved state root value must be a JSON object.",
    };
  }
  if (stored.schemaVersion !== undefined && stored.schemaVersion !== 1) {
    return {
      ok: false,
      classification: "unsupported",
      reason: `Unsupported state schemaVersion: ${String(stored.schemaVersion)}.`,
    };
  }
  if (!isPlainObject(stored.settings)) {
    return {
      ok: false,
      classification: "invalid",
      reason: "Saved state is missing a valid settings object.",
    };
  }
  let validatedSettings;
  try {
    validatedSettings = validateSettings(stored.settings);
  } catch (err) {
    return {
      ok: false,
      classification: "invalid",
      reason: `Saved settings are invalid: ${err.message}`,
    };
  }
  if (
    !Array.isArray(stored.scans) ||
    stored.scans.some((item) => !isPlainObject(item))
  ) {
    return {
      ok: false,
      classification: "invalid",
      reason: "Saved state has a malformed scans array.",
    };
  }
  if (
    !Array.isArray(stored.cleanups) ||
    stored.cleanups.some((item) => !isPlainObject(item))
  ) {
    return {
      ok: false,
      classification: "invalid",
      reason: "Saved state has a malformed cleanups array.",
    };
  }
  if (
    stored.routineSummaries !== undefined &&
    !isPlainObject(stored.routineSummaries)
  ) {
    return {
      ok: false,
      classification: "invalid",
      reason: "Saved state has a malformed routineSummaries object.",
    };
  }
  if (
    stored.recoveryAcknowledgedCleanups !== undefined &&
    (!Array.isArray(stored.recoveryAcknowledgedCleanups) ||
      stored.recoveryAcknowledgedCleanups.some((id) => typeof id !== "string"))
  ) {
    return {
      ok: false,
      classification: "invalid",
      reason: "Saved state has malformed recovery acknowledgment records.",
    };
  }
  let routines;
  try {
    routines = loadRoutinePresets(stored.routines);
  } catch (err) {
    return {
      ok: false,
      classification: "unsupported",
      reason: err.message,
    };
  }
  const unknownTopLevel = {};
  for (const [key, value] of Object.entries(stored)) {
    if (!KNOWN_TOP_LEVEL_KEYS.has(key) && !RETIRED_TOP_LEVEL_KEYS.has(key)) {
      unknownTopLevel[key] = structuredClone(value);
    }
  }
  return {
    ok: true,
    settings: { ...defaults, ...validatedSettings },
    scans: structuredClone(stored.scans),
    cleanups: structuredClone(stored.cleanups),
    routines,
    rawRoutines:
      stored.routines !== undefined ? structuredClone(stored.routines) : undefined,
    routineSummaries: loadRoutineSummaries(stored.routineSummaries),
    lastError: typeof stored.lastError === "string" ? stored.lastError : undefined,
    recoveryAcknowledgedSessionId:
      typeof stored.recoveryAcknowledgedSessionId === "string"
        ? stored.recoveryAcknowledgedSessionId
        : undefined,
    recoveryAcknowledgedCleanups: Array.isArray(
      stored.recoveryAcknowledgedCleanups,
    )
      ? [...stored.recoveryAcknowledgedCleanups]
      : undefined,
    unknownTopLevel,
  };
}

async function readBoundedFile(filePath, fileOps = fsPromises) {
  const st = await fileOps.lstat(filePath, { bigint: true });
  if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1n) {
    throw stateError(
      `State file ${path.basename(filePath)} is not a regular singly-linked file.`,
      "UNSAFE_DATA_DIRECTORY",
    );
  }
  if (st.size > BigInt(MAX_STATE_BYTES)) {
    throw stateError(
      `State file ${path.basename(filePath)} exceeds size budget.`,
      "RECOVERY_REQUIRED",
    );
  }
  const handle = await fileOps.open(filePath, "r");
  try {
    const buffer = Buffer.allocUnsafe(Number(st.size));
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(
        buffer,
        offset,
        buffer.length - offset,
        offset,
      );
      if (!bytesRead) break;
      offset += bytesRead;
    }
    return buffer.subarray(0, offset);
  } finally {
    await handle.close();
  }
}

async function atomicWriteBytes(targetPath, bytes, fileOps = fsPromises) {
  const dir = path.dirname(targetPath);
  const base = path.basename(targetPath);
  const tempPath = path.join(dir, `${base}.${randomUUID()}.tmp`);
  let written = false;
  const handle = await fileOps.open(tempPath, "wx", 0o600);
  try {
    await handle.writeFile(bytes);
    await handle.sync();
    written = true;
  } finally {
    await handle.close();
    if (!written) {
      await fileOps.unlink(tempPath).catch(() => {});
    }
  }
  try {
    await fileOps.rename(tempPath, targetPath);
  } catch (error) {
    await fileOps.unlink(tempPath).catch(() => {});
    throw error;
  }
}

export function validateLifecyclePayload(parsed) {
  if (!isPlainObject(parsed)) return { valid: false, reason: "Not an object" };
  if (parsed.schemaVersion !== 1) {
    return { valid: false, reason: "Unsupported lifecycle schemaVersion" };
  }
  if (
    typeof parsed.sessionId !== "string" ||
    !parsed.sessionId ||
    (parsed.state !== "active" && parsed.state !== "clean")
  ) {
    return { valid: false, reason: "Invalid lifecycle fields" };
  }
  return { valid: true, marker: parsed };
}

export async function loadStateStore(
  dataDir,
  { owner, fileOps = fsPromises } = {},
) {
  const resolvedDir = owner?.dataDir || path.resolve(dataDir);
  const statePath = path.join(resolvedDir, "state.json");
  const previousPath = path.join(resolvedDir, "state.previous.json");
  const lifecyclePath = path.join(resolvedDir, "owner-lifecycle.json");

  const entries = await fsPromises.readdir(resolvedDir);
  const stateTemps = entries.filter((name) => isStateTempName(name));
  const hasState = entries.includes("state.json");
  const hasPrevious = entries.includes("state.previous.json");
  const hasLifecycle = entries.includes("owner-lifecycle.json");

  if (!hasState) {
    if (hasPrevious || hasLifecycle || stateTemps.length > 0) {
      throw stateError(
        "Saved state.json is missing while recovery or previous-state artifacts remain. Run explicit recovery before starting Reclaim.",
        "RECOVERY_REQUIRED",
        {
          classification: "ambiguous",
          hasPrevious,
          hasLifecycle,
          tempFiles: stateTemps,
        },
      );
    }
    const emptyRoutines = loadRoutinePresets(undefined);
    return createStoreHandle({
      dataDir: resolvedDir,
      classification: "missing-first-use",
      loaded: {
        settings: { ...defaults },
        scans: [],
        cleanups: [],
        routines: emptyRoutines,
        rawRoutines: undefined,
        routineSummaries: {},
        unknownTopLevel: {},
      },
      recoveryNotice: null,
      defaultFileOps: fileOps,
    });
  }

  let rawStateText;
  let parsedState;
  try {
    const bytes = await readBoundedFile(statePath, fileOps);
    rawStateText = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      bytes,
    );
    parsedState = JSON.parse(rawStateText);
  } catch (err) {
    if (err?.code === "UNSAFE_DATA_DIRECTORY") throw err;
    throw stateError(
      "Saved state.json is unreadable or corrupt. Run explicit recovery before starting Reclaim.",
      "RECOVERY_REQUIRED",
      { classification: "invalid" },
    );
  }

  const validated = validateStatePayload(parsedState);
  if (!validated.ok) {
    throw stateError(
      `Saved state.json is ${validated.classification}: ${validated.reason}`,
      "RECOVERY_REQUIRED",
      { classification: validated.classification },
    );
  }

  let lifecycleMarker = null;
  if (hasLifecycle) {
    let parsedLifecycle;
    try {
      const bytes = await readBoundedFile(lifecyclePath, fileOps);
      parsedLifecycle = JSON.parse(
        new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
      );
    } catch (err) {
      if (err?.code === "UNSAFE_DATA_DIRECTORY") throw err;
      throw stateError(
        "Ownership lifecycle marker is unreadable or corrupt. Run explicit recovery before starting Reclaim.",
        "RECOVERY_REQUIRED",
        { classification: "ambiguous" },
      );
    }
    const check = validateLifecyclePayload(parsedLifecycle);
    if (!check.valid) {
      throw stateError(
        "Ownership lifecycle marker has an unsupported or invalid format. Run explicit recovery before starting Reclaim.",
        "RECOVERY_REQUIRED",
        { classification: "unsupported" },
      );
    }
    lifecycleMarker = check.marker;
  }

  const ackCleanups = new Set(validated.recoveryAcknowledgedCleanups || []);
  const unfinishedCleanups = validated.cleanups
    .filter(
      (record) =>
        (record.status === "started" || record.status === "partial") &&
        !ackCleanups.has(record.id),
    )
    .map((record) => ({
      id: record.id,
      kind: record.kind,
      path: record.path,
      status: record.status,
      startedAt: record.startedAt ?? null,
      completedAt: record.completedAt ?? null,
    }));

  const uncleanExit =
    lifecycleMarker?.state === "active" &&
    lifecycleMarker.sessionId !== validated.recoveryAcknowledgedSessionId;

  let recoveryNotice = null;
  if (uncleanExit || unfinishedCleanups.length > 0) {
    const reasons = [];
    if (uncleanExit) {
      reasons.push(
        "The previous Reclaim session did not shut down cleanly.",
      );
    }
    if (unfinishedCleanups.length > 0) {
      reasons.push(
        `${unfinishedCleanups.length} cleanup operation(s) ended in a started or partial state.`,
      );
    }
    recoveryNotice = {
      required: true,
      reason: reasons.join(" "),
      uncleanExit,
      priorSessionId: uncleanExit ? lifecycleMarker.sessionId : null,
      unfinishedCleanups,
    };
  }

  return createStoreHandle({
    dataDir: resolvedDir,
    classification: "valid",
    loaded: validated,
    recoveryNotice,
    defaultFileOps: fileOps,
  });
}

function createStoreHandle({
  dataDir,
  classification,
  loaded,
  recoveryNotice,
  defaultFileOps,
}) {
  const sessionId = randomUUID();
  const startedAt = new Date().toISOString();
  const statePath = path.join(dataDir, "state.json");
  const previousPath = path.join(dataDir, "state.previous.json");
  const lifecyclePath = path.join(dataDir, "owner-lifecycle.json");

  let rawRoutines = loaded.rawRoutines;
  let writeChain = Promise.resolve();
  let lastSavedCleanupsActive = false;

  const syncSavedRoutines = (nextRoutines) => {
    if (!isPlainObject(nextRoutines)) return;
    const basePresets = isPlainObject(nextRoutines.rawPresets)
      ? nextRoutines.rawPresets
      : nextRoutines.presets;
    rawRoutines = {
      schemaVersion: nextRoutines.schemaVersion ?? 1,
      presets: structuredClone(basePresets || {}),
      invalidPresets: structuredClone(nextRoutines.invalidPresets || {}),
    };
  };

  const serializeState = (state) => {
    const out = {
      ...loaded.unknownTopLevel,
      settings: state.settings,
      scans: state.scans,
      cleanups: state.cleanups,
      routines:
        rawRoutines !== undefined
          ? rawRoutines
          : {
              schemaVersion: state.routines?.schemaVersion ?? 1,
              presets: state.routines?.presets ?? {},
              invalidPresets: state.routines?.invalidPresets ?? {},
            },
      routineSummaries: state.routineSummaries,
    };
    if (state.lastError !== undefined) out.lastError = state.lastError;
    if (state.recoveryAcknowledgedSessionId !== undefined) {
      out.recoveryAcknowledgedSessionId = state.recoveryAcknowledgedSessionId;
    }
    if (state.recoveryAcknowledgedCleanups !== undefined) {
      out.recoveryAcknowledgedCleanups = state.recoveryAcknowledgedCleanups;
    }
    return JSON.stringify(out);
  };

  const writeLifecycle = async (lifecycleState, cleanupsActive, fileOps) => {
    const ops = { ...fsPromises, ...defaultFileOps, ...fileOps };
    const payload = JSON.stringify({
      schemaVersion: 1,
      sessionId,
      state: lifecycleState,
      startedAt,
      updatedAt: new Date().toISOString(),
      cleanupsActive: Boolean(cleanupsActive),
    });
    await atomicWriteBytes(lifecyclePath, Buffer.from(payload, "utf8"), ops);
  };

  const markLifecycleActive = async (cleanupsActive = false, fileOps) => {
    lastSavedCleanupsActive = Boolean(cleanupsActive);
    writeChain = writeChain
      .catch(() => {})
      .then(() => writeLifecycle("active", lastSavedCleanupsActive, fileOps));
    return writeChain;
  };

  const markLifecycleClean = async (fileOps) => {
    lastSavedCleanupsActive = false;
    writeChain = writeChain
      .catch(() => {})
      .then(() => writeLifecycle("clean", false, fileOps));
    return writeChain;
  };

  const save = (state, { fileOps } = {}) => {
    const ops = { ...fsPromises, ...defaultFileOps, ...fileOps };
    const body = serializeState(state);
    writeChain = writeChain
      .catch(() => {})
      .then(async () => {
        const tempState = path.join(dataDir, `state.${randomUUID()}.tmp`);
        let tempPrev = null;
        let stateWriteCompleted = false;
        let stateRenamed = false;
        let prevRenamed = false;

        try {
          const handle = await ops.open(tempState, "wx", 0o600);
          try {
            await handle.writeFile(body, "utf8");
            await handle.sync();
            stateWriteCompleted = true;
          } finally {
            await handle.close();
          }

          let hasExistingState = false;
          let previousBytes = null;
          try {
            previousBytes = await readBoundedFile(statePath, ops);
            hasExistingState = true;
          } catch (err) {
            if (err?.code !== "ENOENT") throw err;
          }

          if (hasExistingState) {
            tempPrev = path.join(
              dataDir,
              `state.previous.${randomUUID()}.tmp`,
            );
            let prevWritten = false;
            const prevHandle = await ops.open(tempPrev, "wx", 0o600);
            try {
              await prevHandle.writeFile(previousBytes);
              await prevHandle.sync();
              prevWritten = true;
            } finally {
              await prevHandle.close();
              if (!prevWritten) {
                await ops.unlink(tempPrev).catch(() => {});
              }
            }
          }

          await ops.rename(tempState, statePath);
          stateRenamed = true;

          if (tempPrev) {
            await ops.rename(tempPrev, previousPath);
            prevRenamed = true;
          }
        } finally {
          if (!stateRenamed && (stateWriteCompleted || tempState)) {
            await ops.unlink(tempState).catch(() => {});
          }
          if (tempPrev && !prevRenamed) {
            await ops.unlink(tempPrev).catch(() => {});
          }
        }
      });
    return writeChain;
  };

  return {
    dataDir,
    classification,
    sessionId,
    settings: loaded.settings,
    scans: loaded.scans,
    cleanups: loaded.cleanups,
    routines: loaded.routines,
    routineSummaries: loaded.routineSummaries,
    unknownTopLevel: loaded.unknownTopLevel,
    lastError: loaded.lastError,
    recoveryAcknowledgedSessionId: loaded.recoveryAcknowledgedSessionId,
    recoveryAcknowledgedCleanups: loaded.recoveryAcknowledgedCleanups,
    recoveryNotice,
    get writeChain() {
      return writeChain;
    },
    syncSavedRoutines,
    markLifecycleActive,
    markLifecycleClean,
    save,
  };
}
