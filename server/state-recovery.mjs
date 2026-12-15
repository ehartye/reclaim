import { createHash, randomUUID } from "node:crypto";
import {
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  rename,
  unlink,
} from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { acquireDataDirectoryOwner } from "./data-ownership.mjs";
import {
  isLifecycleTempName,
  isStateTempName,
  validateLifecyclePayload,
  validateStatePayload,
} from "./state-store.mjs";

const MAX_INSPECT_BYTES = 64 * 1024 * 1024;

function samePath(a, b) {
  return process.platform === "win32"
    ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase()
    : path.resolve(a) === path.resolve(b);
}

function isWithin(target, parent) {
  const rel = path.relative(path.resolve(parent), path.resolve(target));
  return (
    rel === "" ||
    (!rel.startsWith(".." + path.sep) && rel !== ".." && !path.isAbsolute(rel))
  );
}

async function verifyNoLinks(targetPath, { allowMissing = false } = {}) {
  const resolved = path.resolve(targetPath);
  const root = path.parse(resolved).root;
  const parts = path.relative(root, resolved).split(path.sep).filter(Boolean);
  let current = root;
  let deepestExisting = root;
  for (const part of parts) {
    current = path.join(current, part);
    let st;
    try {
      st = await lstat(current, { bigint: true });
    } catch (err) {
      if (allowMissing && err.code === "ENOENT") break;
      throw err;
    }
    if (st.isSymbolicLink()) {
      throw new Error(`Symbolic link or junction refused: ${current}`);
    }
    deepestExisting = current;
  }
  const real = await realpath(deepestExisting);
  if (!samePath(real, deepestExisting)) {
    throw new Error(`Aliased or reparse path refused: ${deepestExisting}`);
  }
}

async function readExactInfo(filePath) {
  let st;
  try {
    st = await lstat(filePath, { bigint: true });
  } catch (err) {
    if (err.code === "ENOENT") return { exists: false };
    throw err;
  }
  if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1n) {
    return {
      exists: true,
      unsafeLink: true,
      size: Number(st.size),
    };
  }
  if (st.size > BigInt(MAX_INSPECT_BYTES)) {
    return {
      exists: true,
      oversized: true,
      size: Number(st.size),
    };
  }
  const handle = await open(filePath, "r");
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
    const exact = buffer.subarray(0, offset);
    return {
      exists: true,
      size: exact.length,
      sha256: createHash("sha256").update(exact).digest("hex"),
      bytes: exact,
    };
  } finally {
    await handle.close();
  }
}

function summarizeStateFile(info) {
  if (!info.exists) return { exists: false, status: "missing" };
  if (info.unsafeLink) return { exists: true, status: "unsafe-link", size: info.size };
  if (info.oversized) return { exists: true, status: "oversized", size: info.size };
  let parsed;
  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      info.bytes,
    );
    parsed = JSON.parse(text);
  } catch {
    return {
      exists: true,
      status: "corrupt-json",
      size: info.size,
      sha256: info.sha256,
    };
  }
  const validated = validateStatePayload(parsed);
  if (!validated.ok) {
    return {
      exists: true,
      status: validated.classification,
      reason: validated.reason,
      size: info.size,
      sha256: info.sha256,
    };
  }
  const unfinishedCleanups = validated.cleanups
    .filter((c) => c.status === "started" || c.status === "partial")
    .map((c) => ({
      id: c.id,
      kind: c.kind,
      path: c.path,
      status: c.status,
    }));
  return {
    exists: true,
    status: "valid",
    size: info.size,
    sha256: info.sha256,
    scanCount: validated.scans.length,
    cleanupCount: validated.cleanups.length,
    unfinishedCleanups,
    recoveryAcknowledgedSessionId: validated.recoveryAcknowledgedSessionId ?? null,
    recoveryAcknowledgedCleanups: validated.recoveryAcknowledgedCleanups ?? [],
  };
}

function summarizeLifecycleFile(info) {
  if (!info.exists) return { exists: false, status: "missing" };
  if (info.unsafeLink) return { exists: true, status: "unsafe-link", size: info.size };
  if (info.oversized) return { exists: true, status: "oversized", size: info.size };
  let parsed;
  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      info.bytes,
    );
    parsed = JSON.parse(text);
  } catch {
    return {
      exists: true,
      status: "corrupt-json",
      size: info.size,
      sha256: info.sha256,
    };
  }
  const check = validateLifecyclePayload(parsed);
  if (!check.valid) {
    return {
      exists: true,
      status: "invalid",
      reason: check.reason,
      size: info.size,
      sha256: info.sha256,
    };
  }
  return {
    exists: true,
    status: "valid",
    state: check.marker.state,
    sessionId: check.marker.sessionId,
    startedAt: check.marker.startedAt ?? null,
    updatedAt: check.marker.updatedAt ?? null,
    size: info.size,
    sha256: info.sha256,
  };
}

export async function inspectDataDirectory(dataDir) {
  if (typeof dataDir !== "string" || !path.isAbsolute(dataDir)) {
    throw new Error("dataDir must be an absolute path.");
  }
  await verifyNoLinks(dataDir);
  const canonicalDir = await realpath(path.resolve(dataDir));
  const st = await lstat(canonicalDir, { bigint: true });
  if (!st.isDirectory()) {
    throw new Error("dataDir must be a directory.");
  }

  const entries = await readdir(canonicalDir);
  const tempNames = entries.filter(
    (name) => isStateTempName(name) || isLifecycleTempName(name),
  );
  const [stateInfo, prevInfo, lifecycleInfo, leaseStat] = await Promise.all([
    readExactInfo(path.join(canonicalDir, "state.json")),
    readExactInfo(path.join(canonicalDir, "state.previous.json")),
    readExactInfo(path.join(canonicalDir, "owner-lifecycle.json")),
    lstat(path.join(canonicalDir, "owner.lease"), { bigint: true }).catch(
      (err) => (err.code === "ENOENT" ? null : Promise.reject(err)),
    ),
  ]);

  const tempFiles = [];
  for (const name of tempNames.sort()) {
    const info = await readExactInfo(path.join(canonicalDir, name));
    tempFiles.push({
      name,
      size: info.size ?? 0,
      sha256: info.sha256 ?? null,
      unsafeLink: Boolean(info.unsafeLink),
    });
  }

  const stateSummary = summarizeStateFile(stateInfo);
  const previousSummary = summarizeStateFile(prevInfo);
  const lifecycleSummary = summarizeLifecycleFile(lifecycleInfo);

  const errors = [];
  let classification = "valid";
  let recoveryRequired = false;

  if (!stateSummary.exists) {
    if (
      previousSummary.exists ||
      lifecycleSummary.exists ||
      tempFiles.some((t) => isStateTempName(t.name))
    ) {
      classification = "ambiguous";
      recoveryRequired = true;
      errors.push(
        "state.json is missing while previous state, lifecycle, or temporary state files exist.",
      );
    } else {
      classification = "missing-first-use";
    }
  } else if (stateSummary.status !== "valid") {
    classification =
      stateSummary.status === "unsupported" ? "unsupported" : "invalid";
    recoveryRequired = true;
    errors.push(
      stateSummary.reason || `state.json status is ${stateSummary.status}.`,
    );
  } else if (lifecycleSummary.exists && lifecycleSummary.status !== "valid") {
    classification =
      lifecycleSummary.status === "invalid" ? "unsupported" : "ambiguous";
    recoveryRequired = true;
    errors.push(
      lifecycleSummary.reason ||
        `owner-lifecycle.json status is ${lifecycleSummary.status}.`,
    );
  }

  const uncleanExit =
    classification === "valid" &&
    lifecycleSummary.exists &&
    lifecycleSummary.state === "active" &&
    lifecycleSummary.sessionId !== stateSummary.recoveryAcknowledgedSessionId;

  const ackCleanups = new Set(stateSummary.recoveryAcknowledgedCleanups || []);
  const unfinishedCleanups = (stateSummary.unfinishedCleanups || []).filter(
    (c) => !ackCleanups.has(c.id),
  );

  return {
    dataDir: canonicalDir,
    classification,
    recoveryRequired,
    uncleanExit,
    unfinishedCleanups,
    errors,
    files: {
      state: stateSummary,
      previous: previousSummary,
      lifecycle: lifecycleSummary,
      lease: {
        exists: Boolean(leaseStat),
        unsafeLink: Boolean(leaseStat?.isSymbolicLink()),
      },
      tempFiles,
    },
  };
}

async function atomicWriteFileBytes(targetPath, bytes) {
  const tempPath = `${targetPath}.${randomUUID()}.tmp`;
  let written = false;
  const handle = await open(tempPath, "wx", 0o600);
  try {
    await handle.writeFile(bytes);
    await handle.sync();
    written = true;
  } finally {
    await handle.close();
    if (!written) await unlink(tempPath).catch(() => {});
  }
  try {
    await rename(tempPath, targetPath);
  } catch (error) {
    await unlink(tempPath).catch(() => {});
    throw error;
  }
}

export async function restorePreviousState(
  dataDir,
  { archiveDir, leaseAdapter, nativeCacheRoot } = {},
) {
  if (typeof dataDir !== "string" || !path.isAbsolute(dataDir)) {
    throw new Error("dataDir must be an absolute path.");
  }
  if (typeof archiveDir !== "string" || !path.isAbsolute(archiveDir)) {
    throw new Error("archiveDir must be an absolute path.");
  }

  const owner = await acquireDataDirectoryOwner(dataDir, {
    leaseAdapter,
    nativeCacheRoot,
  });

  try {
    const resolvedArchive = path.resolve(archiveDir);
    if (isWithin(resolvedArchive, owner.dataDir)) {
      throw new Error("archiveDir must reside outside the data directory.");
    }
    await verifyNoLinks(resolvedArchive, { allowMissing: true });
    await mkdir(resolvedArchive, { recursive: true });
    await verifyNoLinks(resolvedArchive);

    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const archivePath = path.join(
      resolvedArchive,
      `restore-${stamp}-${randomUUID()}`,
    );
    await mkdir(archivePath, { recursive: true });

    const entries = await readdir(owner.dataDir);
    const candidateNames = [
      "state.json",
      "state.previous.json",
      "owner-lifecycle.json",
      ...entries.filter(
        (name) => isStateTempName(name) || isLifecycleTempName(name),
      ),
    ];
    const archivedFiles = [];
    const seen = new Set();
    let previousInfo = null;
    let lifecycleInfo = null;

    for (const name of candidateNames) {
      if (seen.has(name)) continue;
      seen.add(name);
      const info = await readExactInfo(path.join(owner.dataDir, name));
      if (!info.exists) continue;
      if (info.unsafeLink || info.oversized) {
        throw new Error(`Cannot safely archive ${name}.`);
      }
      await atomicWriteFileBytes(path.join(archivePath, name), info.bytes);
      archivedFiles.push({
        name,
        size: info.size,
        sha256: info.sha256,
      });
      if (name === "state.previous.json") previousInfo = info;
      if (name === "owner-lifecycle.json") lifecycleInfo = info;
    }

    await atomicWriteFileBytes(
      path.join(archivePath, "manifest.json"),
      Buffer.from(
        JSON.stringify(
          {
            schemaVersion: 1,
            archivedAt: new Date().toISOString(),
            dataDir: owner.dataDir,
            archivedFiles,
          },
          null,
          2,
        ) + "\n",
        "utf8",
      ),
    );

    if (!previousInfo) {
      throw new Error(
        "state.previous.json is missing; existing files were archived untouched.",
      );
    }
    let parsedPrevious;
    try {
      parsedPrevious = JSON.parse(
        new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
          previousInfo.bytes,
        ),
      );
    } catch {
      throw new Error(
        "state.previous.json contains invalid JSON; existing files were archived untouched.",
      );
    }
    const validation = validateStatePayload(parsedPrevious);
    if (!validation.ok) {
      throw new Error(
        `state.previous.json is ${validation.classification}: ${validation.reason}`,
      );
    }

    await atomicWriteFileBytes(
      path.join(owner.dataDir, "state.json"),
      previousInfo.bytes,
    );

    for (const item of archivedFiles) {
      if (isStateTempName(item.name) || isLifecycleTempName(item.name)) {
        await unlink(path.join(owner.dataDir, item.name)).catch(() => {});
      }
    }

    if (lifecycleInfo) {
      const lifecycleSummary = summarizeLifecycleFile(lifecycleInfo);
      if (lifecycleSummary.status !== "valid") {
        const now = new Date().toISOString();
        await atomicWriteFileBytes(
          path.join(owner.dataDir, "owner-lifecycle.json"),
          Buffer.from(
            JSON.stringify({
              schemaVersion: 1,
              sessionId: randomUUID(),
              state: "active",
              startedAt: now,
              updatedAt: now,
              cleanupsActive: false,
            }),
            "utf8",
          ),
        );
      }
    }

    return {
      ok: true,
      dataDir: owner.dataDir,
      archivePath,
      restoredSha256: previousInfo.sha256,
      archivedFiles,
    };
  } finally {
    await owner.awaitDrain().catch(() => {});
    await owner.release();
  }
}

function parseCliArgs(argv) {
  const command = argv[0];
  const opts = { command };
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--data-dir" && argv[i + 1]) {
      opts.dataDir = argv[++i];
    } else if (arg === "--archive-dir" && argv[i + 1]) {
      opts.archiveDir = argv[++i];
    } else {
      throw new Error(`Unknown or incomplete argument: ${arg}`);
    }
  }
  return opts;
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    if (opts.command === "inspect") {
      const result = await inspectDataDirectory(path.resolve(opts.dataDir));
      console.log(JSON.stringify(result, null, 2));
      if (result.recoveryRequired) process.exitCode = 2;
    } else if (opts.command === "restore-previous") {
      const result = await restorePreviousState(path.resolve(opts.dataDir), {
        archiveDir: path.resolve(opts.archiveDir),
      });
      console.log(JSON.stringify(result, null, 2));
    } else {
      throw new Error(
        "Usage: node server/state-recovery.mjs <inspect|restore-previous> --data-dir <dir> [--archive-dir <dir>]",
      );
    }
  } catch (error) {
    console.error(error?.message || "State recovery command failed.");
    process.exitCode = 1;
  }
}
