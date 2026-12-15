import http from "node:http";
import {
  containRequest,
  readRequestBody,
  requestUrl,
  sendJson,
  respondToError,
  httpTimeoutOptions,
} from "./http-boundary.mjs";
import { readFile, mkdir, lstat, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { randomBytes } from "node:crypto";
import { openFolder } from "./reveal.mjs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defaults } from "./scanner.mjs";
import { runScanJob } from "./jobs.mjs";
import {
  normalizeRoots,
  git,
  parseWorktrees,
  within,
} from "./project-discovery.mjs";
import { createCleanup } from "./cleanup.mjs";
import { acquireDataDirectoryOwner } from "./data-ownership.mjs";
import { loadStateStore, validateSettings } from "./state-store.mjs";
import { inspectFolderFiles } from "./folder-scan.mjs";
import { findIgnoredFolders } from "./ignored-folders.mjs";
import {
  routineDefinitions,
  getRoutineDefinition,
} from "./routine-policies.mjs";
import {
  defaultRoutinePreset,
  loadRoutinePresets,
  saveRoutinePreset,
  validateRoutinePreset,
} from "./routine-presets.mjs";
import {
  createProofStore,
  defaultRoutineScopes,
  discoverRoutine,
  revalidateRoutineCandidate,
} from "./routine-discovery.mjs";
import {
  ensureInventoryIndex,
  lookupDirectoryInIndex,
  lookupPathInIndex,
  queryIndex,
  streamCsvFromWorker,
  streamReportFromWorker,
} from "./inventory-index.mjs";
import { getRoutineGuide } from "./routine-guides.mjs";
import { probeNpmGuides } from "./routine-probes.mjs";
import {
  compactRoutineSummaries,
  findRoutineSummaryInvalidation,
  toInvalidatedRoutineSummary,
} from "../shared/routine-summaries.ts";
import {
  buildPersistedRoutineSummary,
  loadRoutineSummaries,
  projectRoutineSummaries,
} from "./routine-summaries.mjs";
import { readSpaceBreakdown } from "./space-breakdown.mjs";
import { startBreakdownWorker } from "./breakdown-worker.mjs";

const appRoot = fileURLToPath(new URL("../", import.meta.url));
const error = (message, status = 400) =>
  Object.assign(new Error(message), {
    status,
    publicCode: status >= 500 ? "INTERNAL_ERROR" : "INVALID_REQUEST",
  });

function validate(input, settings = false) {
  const out = {};
  if (!settings && input.folderScanMode !== undefined) {
    if (!["quick", "cached", "fresh"].includes(input.folderScanMode))
      throw error("Choose quick, cached, or fresh folder scanning.");
    out.folderScanMode = input.folderScanMode;
  }
  if (!settings && input.operation !== undefined) {
    if (input.operation !== "folder-sizes")
      throw error("Choose a supported scan operation.");
    out.operation = input.operation;
  }
  if (!settings) out.operation = "folder-sizes";
  if (input.developmentRoots !== undefined) {
    try {
      out.developmentRoots = normalizeRoots(input.developmentRoots);
    } catch (e) {
      throw error(e.message);
    }
  }
  const ranges = {
    folderMinBytes: [0, 1024 ** 5],
  };
  for (const [key, [min, max]] of Object.entries(ranges))
    if (input[key] !== undefined) {
      if (
        !Number.isSafeInteger(input[key]) ||
        input[key] < min ||
        input[key] > max
      )
        throw error(`Invalid ${key}.`);
      out[key] = input[key];
    }
  for (const key of ["skipCloud"])
    if (input[key] !== undefined) {
      if (typeof input[key] !== "boolean") throw error(`Invalid ${key}.`);
      out[key] = input[key];
    }
  if (input.exclusions !== undefined) {
    if (
      !Array.isArray(input.exclusions) ||
      input.exclusions.length > 100 ||
      input.exclusions.some(
        (e) => typeof e !== "string" || !e.trim() || e.length > 1000,
      )
    )
      throw error(
        "Use up to 100 folder names or absolute paths for exclusions.",
      );
    out.exclusions = input.exclusions.map((e) => e.trim());
  }
  if (!settings) {
    if (
      typeof input.root !== "string" ||
      !path.isAbsolute(input.root) ||
      input.root.length > 32000 ||
      input.root.includes("\0")
    )
      throw error("Enter an absolute folder path.");
    if (process.platform === "win32" && !/^[a-z]:[\\/]/i.test(input.root))
      throw error(
        "Choose a local drive folder. Network and device paths are not supported.",
      );
    out.root = path.resolve(input.root);
  }
  return out;
}

// Maintenance validates stored preferences with the same constraints as the API.
// Callers may discard the normalized return value to preserve canonical values.
export { validateSettings };

export async function createApp({
  dataDir = path.join(appRoot, ".reclaim"),
  dev = false,
  revealFolder = openFolder,
  routineProbe = probeNpmGuides,
  // Trusted embedding/test dependency only; HTTP bodies cannot replace cleanup.
  cleanupFactory = createCleanup,
  // Trusted embedding/test settings only; HTTP input cannot change deadlines.
  httpTimeouts,
  // Trusted test-only ownership/state seams; HTTP inputs never supply these.
  leaseAdapter,
  nativeCacheRoot,
  stateFileOps,
} = {}) {
  const owner = await acquireDataDirectoryOwner(dataDir, {
    leaseAdapter,
    nativeCacheRoot,
  });
  let vite;
  let server;
  try {
    const serverOptions = httpTimeoutOptions(httpTimeouts);
    const store = await loadStateStore(owner.dataDir, {
      owner,
      fileOps: stateFileOps,
    });
    await store.markLifecycleActive(false);
    const state = {
      ...store.unknownTopLevel,
      settings: store.settings,
      scans: store.scans,
      cleanups: store.cleanups,
      routines: store.routines,
      routineSummaries: store.routineSummaries,
      ...(store.lastError !== undefined ? { lastError: store.lastError } : {}),
      ...(store.recoveryAcknowledgedSessionId !== undefined
        ? {
            recoveryAcknowledgedSessionId:
              store.recoveryAcknowledgedSessionId,
          }
        : {}),
      ...(store.recoveryAcknowledgedCleanups !== undefined
        ? {
            recoveryAcknowledgedCleanups:
              store.recoveryAcknowledgedCleanups,
          }
        : {}),
    };
    let recoveryNotice = store.recoveryNotice;
    const token = randomBytes(32).toString("hex");
    let job = null;
    const breakdownJobs = new Map();
    const save = () => store.save(state, { fileOps: stateFileOps });
    let mainCheckout = appRoot;
    try {
      mainCheckout = parseWorktrees(
        await git(appRoot, "worktree", "list", "--porcelain", "-z"),
      )[0].worktree;
    } catch {}
    let cleanupBusy = false,
      cleanupIdle = Promise.resolve(),
      resolveCleanupIdle = () => {},
      closed = false,
      closePromise = null;
    const requireRecoveryAcknowledged = () => {
      if (recoveryNotice?.required) {
        throw Object.assign(
          new Error(
            "Review and acknowledge the recovery notice before starting cleanup.",
          ),
          { status: 409, code: "RECOVERY_ACK_REQUIRED" },
        );
      }
    };
    const cleanup = cleanupFactory({
      protectedPaths: [appRoot, mainCheckout, owner.dataDir],
      onRecord: async (record) => {
        const index = state.cleanups.findIndex((r) => r.id === record.id);
        if (index >= 0) state.cleanups[index] = record;
        else state.cleanups.unshift(record);
        if (
          record.status === "deleted" ||
          (record.status === "partial" &&
            ((record.deletedFiles ?? 0) > 0 || (record.deletedBytes ?? 0) > 0))
        ) {
          const nextSummaries = { ...state.routineSummaries };
          let changed = false;
          for (const [routineId, entry] of Object.entries(nextSummaries)) {
            if (!entry || entry.invalidated === true) continue;
            const inv = findRoutineSummaryInvalidation(entry, state.cleanups);
            if (inv.invalidated) {
              nextSummaries[routineId] = toInvalidatedRoutineSummary(
                entry,
                inv,
              );
              changed = true;
            }
          }
          if (changed) {
            state.routineSummaries = compactRoutineSummaries(nextSummaries);
          }
        }
        await save();
        await store.markLifecycleActive(record.status === "started");
      },
    });
    const proofStore = createProofStore();
    const settingsKey = () => JSON.stringify(state.settings);
    const routineInput = (operation) => {
      try {
        return operation();
      } catch (cause) {
        throw error(cause.message);
      }
    };
    const exactKeys = (value, allowed) => {
      if (
        !value ||
        typeof value !== "object" ||
        Array.isArray(value) ||
        Object.keys(value).some((key) => !allowed.includes(key))
      )
        throw error("Use only the supported routine parameters.");
    };
    const routineCatalog = () => ({
      definitions: routineDefinitions,
      presets: Object.fromEntries(
        routineDefinitions.map((definition) => [
          definition.id,
          state.routines.presets[definition.id] ||
            defaultRoutinePreset(
              definition.id,
              state.settings.developmentRoots,
            ),
        ]),
      ),
      invalidPresets: state.routines.invalidPresets,
      presetNotices: state.routines.presetNotices || {},
    });
    const routineBusy = async (operation) => {
      if (job || cleanupBusy || closed)
        throw error("Wait for the active scan or cleanup to finish.", 409);
      let resolveDrained;
      const drained = new Promise((resolve) => {
        resolveDrained = resolve;
      });
      const admission = owner.admit("routine-or-cleanup", "busy", () => {}, drained);
      cleanupBusy = true;
      cleanupIdle = new Promise((resolve) => {
        resolveCleanupIdle = resolve;
      });
      try {
        return await operation();
      } finally {
        cleanupBusy = false;
        resolveCleanupIdle();
        admission.release();
        resolveDrained();
      }
    };
    const locations = [];
    for (const [label, target] of [
      ["Home", homedir()],
      ["Downloads", path.join(homedir(), "Downloads")],
      ["Documents", path.join(homedir(), "Documents")],
      ["Projects", path.join(homedir(), "repos")],
    ]) {
      try {
        if ((await lstat(target)).isDirectory())
          locations.push({ label, path: target });
      } catch {}
    }
    if (dev) {
      const { createServer } = await import("vite");
      vite = await createServer({
        root: appRoot,
        server: { middlewareMode: true },
        appType: "spa",
      });
    }
    server = http.createServer(
      { ...serverOptions, maxHeaderSize: 16384 },
      containRequest(handleRequest),
    );
    async function handleRequest(req, res) {
      try {
        const port = server.address()?.port;
        const allowedHosts = new Set([
          `127.0.0.1:${port}`,
          `localhost:${port}`,
        ]);
        if (!allowedHosts.has(req.headers.host)) {
          res.writeHead(403);
          res.end("Invalid host");
          return;
        }
        const origin = `http://${req.headers.host}`;
        if (req.headers.origin && req.headers.origin !== origin) {
          res.writeHead(403);
          res.end("Foreign origin refused");
          return;
        }
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.setHeader("Referrer-Policy", "no-referrer");
        const url = requestUrl(req.url, origin);
        const json = (data, status = 200) => sendJson(res, data, status);
        if (closed) throw error("Reclaim is shutting down.", 503);
        if (url.pathname.startsWith("/api/")) {
          res.setHeader("Cache-Control", "no-store");
          if (req.method === "GET" && url.pathname === "/api/state") {
            const breakdownIds = new Set();
            try {
              for (const name of await readdir(owner.dataDir)) {
                if (name.endsWith(".breakdown.json")) {
                  breakdownIds.add(name.slice(0, -".breakdown.json".length));
                }
              }
            } catch {}
            json({
              product: "reclaim",
              ...state,
              scans: state.scans.map((scan) => ({
                ...scan,
                hasBreakdown: breakdownIds.has(scan.id),
              })),
              routineSummaries: projectRoutineSummaries(
                state.routineSummaries,
                state.cleanups,
                routineDefinitions,
              ),
              recoveryNotice: recoveryNotice
                ? {
                    required: true,
                    reason: recoveryNotice.reason,
                    uncleanExit: recoveryNotice.uncleanExit,
                    unfinishedCleanups: recoveryNotice.unfinishedCleanups,
                  }
                : null,
              token,
              locations,
              cleanupBusy,
              job: job
                ? {
                    id: job.id,
                    root: job.root,
                    progress: job.progress,
                    error: job.error,
                  }
                : null,
            });
            return;
          }
          if (req.method === "GET" && url.pathname === "/api/routines") {
            json(routineCatalog());
            return;
          }
          if (
            req.method === "GET" &&
            url.pathname === "/api/routines/summaries"
          ) {
            json({
              summaries: projectRoutineSummaries(
                state.routineSummaries,
                state.cleanups,
                routineDefinitions,
              ),
            });
            return;
          }
          const breakdownGetMatch = url.pathname.match(
            /^\/api\/scans\/([a-f\d-]+)\/breakdown$/,
          );
          if (req.method === "GET" && breakdownGetMatch) {
            const scanId = breakdownGetMatch[1];
            if (!state.scans.some((s) => s.id === scanId))
              throw error("Scan not found.", 404);
            const result = await readSpaceBreakdown(owner.dataDir, scanId);
            if (!result.ok) {
              if (result.reason === "not-found") {
                sendJson(
                  res,
                  { error: result.message, code: "BREAKDOWN_NOT_GENERATED" },
                  404,
                );
                return;
              }
              sendJson(
                res,
                { error: result.message, code: "BREAKDOWN_UNREADABLE" },
                400,
              );
              return;
            }
            json(result.breakdown);
            return;
          }
          const match = url.pathname.match(
            /^\/api\/scans\/([a-f\d-]+)(?:\/(report\.(?:csv|json)))?$/,
          );
          if (req.method === "GET" && match) {
            const scanId = match[1];
            if (!state.scans.some((s) => s.id === scanId))
              throw error("Scan not found.", 404);
            if (match[2] === "report.csv") {
              await streamCsvFromWorker({
                dataDir: owner.dataDir,
                scanId,
                owner,
                req,
                res,
              });
              return;
            }
            await streamReportFromWorker({
              dataDir: owner.dataDir,
              scanId,
              wrapExport: match[2] === "report.json",
              owner,
              req,
              res,
            });
            return;
          }
          if (
            [
              "/api/development",
              "/api/development/quick",
              "/api/intelligence",
              "/api/intelligence/start",
              "/api/measurements/start",
              "/api/measurements/cancel",
              "/api/review",
            ].includes(url.pathname)
          )
            throw error("Endpoint not found.", 404);
          if (req.method !== "POST") throw error("Endpoint not found.", 404);
          if (req.headers["x-reclaim-token"] !== token)
            throw error("Session token missing. Reload the app.", 403);
          if (!req.headers["content-type"]?.startsWith("application/json"))
            throw error("Expected JSON.");
          const raw = await readRequestBody(req);
          let body;
          try {
            body = JSON.parse(raw);
          } catch {
            throw error("Invalid JSON.");
          }
          if (!body || typeof body !== "object" || Array.isArray(body))
            throw error("Expected an object.");
          if (url.pathname === "/api/recovery/acknowledge") {
            exactKeys(body, []);
            if (recoveryNotice?.required) {
              if (recoveryNotice.priorSessionId) {
                state.recoveryAcknowledgedSessionId =
                  recoveryNotice.priorSessionId;
              }
              const ackIds = new Set(
                Array.isArray(state.recoveryAcknowledgedCleanups)
                  ? state.recoveryAcknowledgedCleanups
                  : [],
              );
              for (const item of recoveryNotice.unfinishedCleanups || []) {
                if (item?.id) ackIds.add(item.id);
              }
              state.recoveryAcknowledgedCleanups = [...ackIds];
              await save();
              recoveryNotice = null;
            }
            json({ ok: true, recoveryNotice: null });
            return;
          }
          if (url.pathname === "/api/routines/presets") {
            await routineBusy(async () => {
              const next = routineInput(() =>
                saveRoutinePreset(state.routines, body, {
                  roots: state.settings.developmentRoots,
                }),
              );
              state.routines = next;
              store.syncSavedRoutines(next);
              proofStore.deleteByRoutineId(body.routineId);
              delete state.routineSummaries[body.routineId];
              await save();
            });
            json(routineCatalog());
            return;
          }
          if (url.pathname === "/api/routines/run") {
            exactKeys(body, ["routineId", "parameters", "scanId"]);
            const definition = routineInput(() =>
              getRoutineDefinition(body.routineId),
            );
            if (body.parameters !== undefined)
              exactKeys(body.parameters, [
                "minimumBytes",
                "minimumAgeDays",
                "roots",
                "policyVersion",
              ]);
            if (body.scanId !== undefined && typeof body.scanId !== "string")
              throw error("Choose a known scan.");
            const run = await routineBusy(async () => {
              const started = Date.now(),
                initialSettings = settingsKey();
              const settings = structuredClone(state.settings);
              const saved = state.routines.presets[definition.id];
              if (
                !saved &&
                state.routines.invalidPresets[definition.id] &&
                body.parameters === undefined
              )
                throw error(
                  "Correct and save this routine's invalid preset before running.",
                );
              const parameters = routineInput(() =>
                validateRoutinePreset({
                  ...(saved ||
                    defaultRoutinePreset(
                      definition.id,
                      settings.developmentRoots,
                    )),
                  ...(body.parameters || {}),
                  routineId: definition.id,
                }),
              );
              let indexMeta;
              let scopedRows;
              if (body.scanId !== undefined) {
                if (!state.scans.some((s) => s.id === body.scanId))
                  throw error("Scan not found.", 404);
                indexMeta = await ensureInventoryIndex(
                  owner.dataDir,
                  body.scanId,
                  { owner },
                );
              }
              const probe = definition.id.startsWith("npm-")
                ? await routineProbe()
                : { scopes: [], notices: [] };
              if (closed || settingsKey() !== initialSettings)
                throw error(
                  "Settings changed during discovery. Run the routine again.",
                  409,
                );
              const guideScopes =
                definition.id.startsWith("npm-") && probe.scopes.length
                  ? probe.scopes.filter(
                      (scope) => scope.routineId === definition.id,
                    )
                  : undefined;
              if (indexMeta) {
                if (definition.scope === "project") {
                  const effectiveRoots = normalizeRoots(
                    parameters.roots.length
                      ? parameters.roots
                      : settings.developmentRoots || [],
                  );
                  if (effectiveRoots.length > 0) {
                    const queryResult = await queryIndex(
                      owner.dataDir,
                      body.scanId,
                      {
                        mode: "project-scopes",
                        roots: effectiveRoots,
                        routineId: definition.id,
                        owner,
                      },
                    );
                    scopedRows = queryResult.rows;
                  } else {
                    scopedRows = [];
                  }
                } else {
                  const candidateScopes =
                    guideScopes ?? defaultRoutineScopes(definition.id);
                  const exactScopePaths = candidateScopes
                    .map((scope) =>
                      typeof scope?.path === "string" &&
                      path.isAbsolute(scope.path)
                        ? path.resolve(scope.path)
                        : null,
                    )
                    .filter((p) => p && within(p, indexMeta.root));
                  if (exactScopePaths.length > 0) {
                    const queryResult = await queryIndex(
                      owner.dataDir,
                      body.scanId,
                      {
                        mode: "lookup-paths",
                        paths: exactScopePaths,
                        owner,
                      },
                    );
                    scopedRows = queryResult.rows;
                  } else {
                    scopedRows = [];
                  }
                }
              }
              const remaining = 30000 - (Date.now() - started);
              if (remaining <= 0)
                throw error(
                  "Routine discovery budget elapsed. Narrow the scope and run again.",
                  409,
                );
              const run = await discoverRoutine({
                routineId: definition.id,
                parameters,
                indexMeta,
                scopedRows,
                settings,
                protectedReason: cleanup.protectionReason,
                budgetMs: remaining,
                proofStore,
                ...(guideScopes ? { guideScopes } : {}),
                guideForCandidate: (routineId, target, scope) =>
                  getRoutineGuide(routineId, {
                    path: target,
                    qualification: scope.qualification,
                  }),
              });
              if (closed || settingsKey() !== initialSettings) {
                proofStore.delete(run.id);
                throw error(
                  "Settings changed during discovery. Run the routine again.",
                  409,
                );
              }
              run.notices.push(...probe.notices);
              const previousSummaries = state.routineSummaries;
              state.routineSummaries = compactRoutineSummaries({
                ...state.routineSummaries,
                [definition.id]: buildPersistedRoutineSummary(run, definition),
              });
              try {
                await save();
              } catch (saveError) {
                state.routineSummaries = previousSummaries;
                proofStore.delete(run.id);
                throw saveError;
              }
              return run;
            });
            json(run);
            return;
          }
          if (url.pathname === "/api/routines/candidates/prepare") {
            requireRecoveryAcknowledged();
            exactKeys(body, ["runId", "candidateId"]);
            if (
              typeof body.runId !== "string" ||
              typeof body.candidateId !== "string"
            )
              throw error("Choose a known routine candidate.");
            const preview = await routineBusy(async () => {
              if (!proofStore.has(body.runId))
                throw error(
                  "Routine evidence is stale or unknown. Run the routine again.",
                  409,
                );
              const initialSettings = settingsKey();
              let target;
              try {
                target = await revalidateRoutineCandidate(
                  body.runId,
                  body.candidateId,
                  {
                    settings: state.settings,
                    protectedReason: cleanup.protectionReason,
                    proofStore,
                  },
                );
              } catch (cause) {
                throw error(cause.message, 409);
              }
              if (settingsKey() !== initialSettings)
                throw error("Settings changed. Run the routine again.", 409);
              const preview = await cleanup.prepare(
                target.path,
                target.kind,
                target.context,
              );
              if (settingsKey() !== initialSettings)
                throw error(
                  "Settings changed during preparation. Run the routine again.",
                  409,
                );
              return preview;
            });
            json(preview);
            return;
          }
          if (url.pathname === "/api/folders/ignored") {
            if (
              !Number.isSafeInteger(body.minimumBytes) ||
              body.minimumBytes < 0 ||
              body.minimumBytes > 1024 ** 5
            )
              throw error("Choose a valid folder size threshold.");
            if (
              typeof body.scanId !== "string" ||
              !state.scans.some((s) => s.id === body.scanId)
            )
              throw error("Scan not found.", 404);
            const indexMeta = await ensureInventoryIndex(
              owner.dataDir,
              body.scanId,
              { owner },
            );
            const exclusions = [
              ...indexMeta.options.exclusions,
              ...state.settings.exclusions,
            ];
            const skipCloud =
              state.settings.skipCloud || indexMeta.options.skipCloud;
            const indexed = await queryIndex(owner.dataDir, body.scanId, {
              mode: "ignored-candidates",
              minimumBytes: body.minimumBytes,
              maxDirectories: 10000,
              exclusions,
              skipCloud,
              owner,
            });
            json(
              await findIgnoredFolders(indexed, body.minimumBytes, {
                exclusions,
                skipCloud,
                protectedReason: cleanup.protectionReason,
              }),
            );
            return;
          }
          if (url.pathname === "/api/folders/inspect") {
            if (typeof body.path !== "string" || !path.isAbsolute(body.path))
              throw error("Choose a known folder.");
            if (
              typeof body.scanId !== "string" ||
              !state.scans.some((s) => s.id === body.scanId)
            )
              throw error("Scan not found.", 404);
            const target = path.resolve(body.path);
            await ensureInventoryIndex(owner.dataDir, body.scanId, { owner });
            const lookup = await lookupDirectoryInIndex(
              owner.dataDir,
              body.scanId,
              target,
              { owner },
            );
            if (!lookup.found)
              throw error("Choose a folder in this saved scan.");
            const offset = body.offset ?? 0,
              limit = body.limit ?? 100;
            if (
              !Number.isSafeInteger(offset) ||
              offset < 0 ||
              offset > 2147483647 ||
              !Number.isSafeInteger(limit) ||
              limit < 1 ||
              limit > 200
            )
              throw error("Use a valid file page (up to200 entries).");
            const listing = await inspectFolderFiles({
              root: target,
              offset,
              limit,
              exclusions: [
                ...new Set([
                  ...lookup.indexMeta.options.exclusions,
                  ...state.settings.exclusions,
                ]),
              ],
              skipCloud:
                state.settings.skipCloud || lookup.indexMeta.options.skipCloud,
            });
            json(listing);
            return;
          }
          if (url.pathname === "/api/scans") {
            const options = { ...state.settings, ...validate(body) };
            if (job || cleanupBusy || owner.admissionsStopped)
              throw error("A scan or cleanup is already running.", 409);
            let info;
            try {
              info = await lstat(options.root);
            } catch {
              throw error("Folder not found or inaccessible.");
            }
            if (!info.isDirectory() || info.isSymbolicLink())
              throw error("Choose a regular folder.");
            // Filesystem validation yields; another request may have started a scan meanwhile.
            if (job || cleanupBusy || owner.admissionsStopped)
              throw error("A scan or cleanup is already running.", 409);
            const controller = new AbortController();
            const scanId = randomBytes(8).toString("hex");
            let resolveScanDrained;
            const scanDrained = new Promise((resolve) => {
              resolveScanDrained = resolve;
            });
            const admission = owner.admit(
              "scan",
              scanId,
              () => controller.abort(),
              scanDrained,
            );
            const cleanupChanges = state.cleanups
              .filter((r) => typeof r?.path === "string")
              .map((r) => ({
                path: r.path,
                changedAt: Date.parse(r.completedAt || r.startedAt),
              }))
              .filter((c) => Number.isFinite(c.changedAt));
            const current = {
              id: scanId,
              root: options.root,
              controller,
              progress: {
                phase: "Starting scan",
                fileCount: 0,
                totalBytes: 0,
                current: options.root,
              },
            };
            job = current;
            delete state.lastError;
            current.promise = (async () => {
              try {
                const summary = await runScanJob({
                  options,
                  dataDir: owner.dataDir,
                  signal: controller.signal,
                  cleanupChanges,
                  onProgress: (p) => {
                    current.progress = p;
                  },
                });
                state.scans.unshift(summary);
                await save();
              } catch (e) {
                current.error = e.message;
                state.lastError = e.message;
                try {
                  await save();
                } catch (persistError) {
                  state.lastError = `${e.message} History could not be saved: ${persistError.message}`;
                }
              } finally {
                job = null;
                admission.release();
                resolveScanDrained();
              }
            })();
            json({ id: current.id }, 202);
            return;
          }
          if (url.pathname === "/api/cancel") {
            job?.controller.abort();
            json({ ok: true });
            return;
          }
          const breakdownPostMatch = url.pathname.match(
            /^\/api\/scans\/([a-f\d-]+)\/breakdown$/,
          );
          if (breakdownPostMatch) {
            if (closed || owner.admissionsStopped)
              throw error("Reclaim is shutting down.", 503);
            const scanId = breakdownPostMatch[1];
            if (!state.scans.some((s) => s.id === scanId))
              throw error("Scan not found.", 404);
            let active = breakdownJobs.get(scanId);
            if (!active) {
              const worker = startBreakdownWorker({
                dataDir: owner.dataDir,
                scanId,
                owner,
              });
              let resolveDrained;
              const drained = new Promise((resolve) => {
                resolveDrained = resolve;
              });
              const admission = owner.admit(
                "breakdown",
                scanId,
                () => worker.terminate(),
                drained,
              );
              const promise = worker.promise.finally(() => {
                if (breakdownJobs.get(scanId) === active) {
                  breakdownJobs.delete(scanId);
                }
                admission.release();
                resolveDrained();
              });
              promise.catch(() => {});
              active = {
                promise,
                terminate: worker.terminate,
              };
              breakdownJobs.set(scanId, active);
            }
            try {
              const breakdown = await active.promise;
              if (closed) {
                throw error("Reclaim is shutting down.", 409);
              }
              json(breakdown);
            } catch (cause) {
              if (closed || cause?.code === "ABORTED") {
                throw error("Reclaim is shutting down.", 409);
              }
              if (cause?.status && cause.status < 500 && cause.code) {
                sendJson(
                  res,
                  { error: cause.message, code: cause.code },
                  cause.status,
                );
                return;
              }
              throw cause;
            }
            return;
          }
          if (url.pathname === "/api/settings") {
            if (cleanupBusy)
              throw error("Wait for the cleanup inspection to finish.", 409);
            state.settings = { ...state.settings, ...validate(body, true) };
            proofStore.clear();
            state.routineSummaries = {};
            await save();
            json(state.settings);
            return;
          }
          if (
            url.pathname === "/api/cleanup/prepare" ||
            url.pathname === "/api/cleanup/execute"
          ) {
            requireRecoveryAcknowledged();
            if (job || cleanupBusy || owner.admissionsStopped)
              throw error("Wait for the active scan or cleanup to finish.", 409);
            const isExecute = url.pathname.endsWith("/execute");
            let preparedTarget,
              preparedKind = "generated",
              preparedContext = {};
            if (!isExecute) {
              if (body.targetId !== undefined || body.findingId !== undefined)
                throw error(
                  "Legacy target and finding preparation are unsupported. Choose a saved folder or routine.",
                );
              if (
                typeof body.scanId === "string" &&
                typeof body.directoryPath === "string"
              ) {
                if (!state.scans.some((s) => s.id === body.scanId))
                  throw error("Scan not found.", 404);
                const resolved = path.resolve(body.directoryPath);
                await ensureInventoryIndex(owner.dataDir, body.scanId, {
                  owner,
                });
                const lookup = await lookupDirectoryInIndex(
                  owner.dataDir,
                  body.scanId,
                  resolved,
                  { owner },
                );
                if (!lookup.found || !lookup.directory)
                  throw error("Choose a folder in this saved scan.");
                preparedTarget = lookup.directory.path;
                preparedKind = "generated";
                try {
                  if ((await lstat(path.join(preparedTarget, ".git"))).isFile())
                    preparedKind = "worktree";
                } catch (e) {
                  if (e.code !== "ENOENT") throw e;
                }
                preparedContext = { scanId: body.scanId };
              } else {
                throw error(
                  "Choose a folder in a saved scan or use routine preparation.",
                );
              }
              if (job || cleanupBusy || owner.admissionsStopped)
                throw error(
                  "Wait for the active scan or cleanup to finish.",
                  409,
                );
            }
            let resolveDrained;
            const drained = new Promise((resolve) => {
              resolveDrained = resolve;
            });
            const admission = owner.admit("cleanup", url.pathname, () => {}, drained);
            cleanupBusy = true;
            cleanupIdle = new Promise((resolve) => {
              resolveCleanupIdle = resolve;
            });
            try {
              if (isExecute) {
                const result = await cleanup.execute(
                  body.id,
                  body.confirmation,
                );
                json(result);
                return;
              }
              const preview = await cleanup.prepare(
                preparedTarget,
                preparedKind,
                preparedContext,
              );
              json(preview);
              return;
            } finally {
              cleanupBusy = false;
              resolveCleanupIdle();
              admission.release();
              resolveDrained();
            }
          }
          if (url.pathname === "/api/shutdown") {
            if (job || cleanupBusy)
              throw error(
                "Finish active scans and cleanup before closing Reclaim.",
                409,
              );
            json({ ok: true });
            void closeApp();
            return;
          }
          if (url.pathname === "/api/reveal") {
            if (
              typeof body.scanId !== "string" ||
              !state.scans.some((s) => s.id === body.scanId)
            )
              throw error("Scan not found.", 404);
            if (typeof body.path !== "string" || !path.isAbsolute(body.path))
              throw error("Choose a path from this scan.");
            await ensureInventoryIndex(owner.dataDir, body.scanId, { owner });
            const lookup = await lookupPathInIndex(
              owner.dataDir,
              body.scanId,
              body.path,
              { owner },
            );
            if (!lookup.matchesRoot && !lookup.found)
              throw error("Choose a path from this scan.");
            let target = path.resolve(
              lookup.matchesRoot
                ? lookup.indexMeta.root
                : lookup.directory?.path || body.path,
            );
            const info = await lstat(target);
            if (info.isSymbolicLink())
              throw error("Path has become a filesystem link. Rescan it.");
            if (!info.isDirectory()) target = path.dirname(target);
            await revealFolder(target);
            json({ ok: true, folder: target });
            return;
          }
          throw error("Endpoint not found.", 404);
        }
        if (vite) {
          await new Promise((resolve, reject) => {
            const cleanup = () => {
              res.off("finish", done);
              res.off("close", done);
            };
            const done = () => {
              cleanup();
              resolve();
            };
            res.once("finish", done);
            res.once("close", done);
            try {
              vite.middlewares(req, res, (cause) => {
                if (cause) {
                  cleanup();
                  reject(cause);
                  return;
                }
                try {
                  if (
                    !res.headersSent &&
                    !res.writableEnded &&
                    !res.destroyed
                  ) {
                    res.writeHead(404);
                    res.end();
                  }
                } catch (failure) {
                  cleanup();
                  reject(failure);
                }
              });
            } catch (cause) {
              res.off("finish", done);
              res.off("close", done);
              reject(cause);
            }
          });
          return;
        }
        res.setHeader(
          "Content-Security-Policy",
          "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
        );
        const relative = decodeURIComponent(url.pathname).replace(/^\/+/, "");
        let target = path.resolve(appRoot, "dist", relative || "index.html");
        if (!target.startsWith(path.join(appRoot, "dist") + path.sep))
          throw error("Not found.", 404);
        let contents;
        try {
          contents = await readFile(target);
        } catch {
          target = path.join(appRoot, "dist", "index.html");
          contents = await readFile(target);
        }
        const mime = {
          ".html": "text/html",
          ".js": "text/javascript",
          ".css": "text/css",
          ".svg": "image/svg+xml",
          ".woff2": "font/woff2",
        };
        res.writeHead(200, {
          "Content-Type":
            mime[path.extname(target)] || "application/octet-stream",
        });
        res.end(contents);
      } catch (cause) {
        if (cause?.code === "RECOVERY_ACK_REQUIRED") {
          sendJson(
            res,
            { error: cause.message, code: "RECOVERY_ACK_REQUIRED" },
            409,
          );
          return;
        }
        if (cause?.code === "PROOF_BUDGET_EXCEEDED") {
          sendJson(
            res,
            { error: cause.message, code: "PROOF_BUDGET_EXCEEDED" },
            507,
          );
          return;
        }
        respondToError(req, res, cause);
      }
    }
    function closeApp() {
      if (closePromise) return closePromise;
      closePromise = (async () => {
        let drained = false;
        try {
          closed = true;
          owner.stopAdmissions();
          job?.controller.abort();
          owner.cancel();
          const activeBreakdowns = [...breakdownJobs.values()].map(
            async (active) => {
              try {
                await active.terminate();
              } catch {}
              try {
                await active.promise;
              } catch {}
            },
          );
          await Promise.allSettled([
            job?.promise,
            ...activeBreakdowns,
            cleanupIdle,
            store.writeChain,
          ]);
          try {
            await owner.awaitDrain();
            drained = true;
            await store.markLifecycleClean();
          } finally {
            proofStore.dispose();
            try {
              await vite?.close();
            } catch {}
            if (server.listening) {
              server.closeAllConnections();
              await new Promise((r) => server.close(r));
            }
            if (drained) {
              await owner.release();
            }
          }
        } catch (err) {
          closePromise = null;
          throw err;
        }
      })();
      return closePromise;
    }
    return {
      server,
      state,
      close: closeApp,
    };
  } catch (initError) {
    await vite?.close().catch(() => {});
    if (server?.listening) {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    }
    await owner.awaitDrain().catch(() => {});
    await owner.release().catch(() => {});
    throw initError;
  }
}
