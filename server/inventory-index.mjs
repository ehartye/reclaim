import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { lstat, mkdir, open, readFile, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  adaptLegacyDirectoryEvidence,
  adaptLegacyReportEvidence,
  isValidIsoDate,
  isValidLogicalBytes,
  MAX_OMISSION_DETAILS,
} from "../shared/inventory-evidence.ts";

export const INVENTORY_INDEX_VERSION = 1;
export const INVENTORY_INDEX_SCHEMA = "reclaim.inventory-index/1";
export const MAX_READ_CACHE_BYTES = 32 * 1024 * 1024;
export const INDEX_MAX_LIST_ITEMS = MAX_OMISSION_DETAILS;
export const WORKER_OLD_SPACE_ARG = "--max-old-space-size=160";

const INDEX_WORKER_PATH = fileURLToPath(
  new URL("./index-worker.mjs", import.meta.url),
);
const REPORT_WORKER_PATH = fileURLToPath(
  new URL("./report-worker.mjs", import.meta.url),
);

const VALID_EVIDENCE_KINDS = new Set([
  "measured",
  "lower-bound",
  "cached",
  "unknown",
]);

function indexError(message, code = "INDEX_UNAVAILABLE", status = 500) {
  return Object.assign(new Error(message), {
    code,
    status,
    publicCode:
      status === 404
        ? "INVALID_REQUEST"
        : status >= 500
          ? "INTERNAL_ERROR"
          : "INVALID_REQUEST",
  });
}

export function isValidScanId(scanId) {
  return (
    typeof scanId === "string" &&
    scanId.length > 0 &&
    scanId.length <= 128 &&
    /^[a-f\d-]+$/i.test(scanId)
  );
}

export function intelligenceDirPath(dataDir) {
  return path.join(path.resolve(dataDir), "intelligence");
}

export function indexMetaPath(dataDir, scanId) {
  if (!isValidScanId(scanId)) {
    throw indexError("Choose a valid scan identifier.", "INVALID_SCAN_ID", 400);
  }
  return path.join(intelligenceDirPath(dataDir), `${scanId}.index.meta.json`);
}

export function indexRecordsPath(dataDir, scanId) {
  if (!isValidScanId(scanId)) {
    throw indexError("Choose a valid scan identifier.", "INVALID_SCAN_ID", 400);
  }
  return path.join(intelligenceDirPath(dataDir), `${scanId}.index.ndjson`);
}

export function reportFilePath(dataDir, scanId) {
  if (!isValidScanId(scanId)) {
    throw indexError("Choose a valid scan identifier.", "INVALID_SCAN_ID", 400);
  }
  return path.join(path.resolve(dataDir), `${scanId}.json`);
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function canonicalCacheValue(value) {
  if (Array.isArray(value)) {
    return "[" + value.map(canonicalCacheValue).join(",") + "]";
  }
  if (isPlainObject(value)) {
    return (
      "{" +
      Object.keys(value)
        .sort()
        .map((k) => JSON.stringify(k) + ":" + canonicalCacheValue(value[k]))
        .join(",") +
      "}"
    );
  }
  return JSON.stringify(value);
}

// 32 MiB UTF-8 byte-accounted LRU read cache for index metadata and bounded queries.
const readCache = new Map();
let readCacheBytes = 0;
let readCacheHits = 0;
let readCacheMisses = 0;
let readCacheEvictions = 0;
let readCacheOversizedSkips = 0;

export function getReadCacheStats() {
  return {
    bytes: readCacheBytes,
    maxBytes: MAX_READ_CACHE_BYTES,
    entries: readCache.size,
    hits: readCacheHits,
    misses: readCacheMisses,
    evictions: readCacheEvictions,
    oversizedSkips: readCacheOversizedSkips,
  };
}

export function clearReadCache() {
  readCache.clear();
  readCacheBytes = 0;
}

function cacheDelete(key) {
  const existing = readCache.get(key);
  if (!existing) return;
  readCache.delete(key);
  readCacheBytes = Math.max(0, readCacheBytes - existing.bytes);
}

function cacheGet(key, expectedVersionTag) {
  const entry = readCache.get(key);
  if (!entry) {
    readCacheMisses += 1;
    return null;
  }
  if (
    expectedVersionTag !== undefined &&
    entry.versionTag !== expectedVersionTag
  ) {
    cacheDelete(key);
    readCacheMisses += 1;
    return null;
  }
  // Refresh LRU recency.
  readCache.delete(key);
  readCache.set(key, entry);
  readCacheHits += 1;
  return entry.value;
}

function cacheSet(key, value, versionTag) {
  let encoded;
  try {
    encoded = JSON.stringify(value);
  } catch {
    return false;
  }
  const bytes = Buffer.byteLength(encoded, "utf8");
  if (bytes > MAX_READ_CACHE_BYTES) {
    readCacheOversizedSkips += 1;
    cacheDelete(key);
    return false;
  }
  cacheDelete(key);
  while (readCacheBytes + bytes > MAX_READ_CACHE_BYTES && readCache.size > 0) {
    const oldestKey = readCache.keys().next().value;
    cacheDelete(oldestKey);
    readCacheEvictions += 1;
  }
  readCache.set(key, { value, bytes, versionTag });
  readCacheBytes += bytes;
  return true;
}

function invalidateScanCache(dataDir, scanId) {
  const resolvedDir = path.resolve(dataDir);
  const prefix = `${resolvedDir}\0${scanId}\0`;
  for (const key of [...readCache.keys()]) {
    if (key.startsWith(prefix)) {
      cacheDelete(key);
    }
  }
}

export function buildIndexRecordFromDir(dir, report) {
  if (!isPlainObject(dir) || typeof dir.path !== "string" || !dir.path) {
    throw indexError(
      "Directory record is missing a valid path.",
      "UNREADABLE_REPORT",
      400,
    );
  }
  const bytes = isValidLogicalBytes(dir.bytes) ? dir.bytes : null;
  const fileCount =
    Number.isSafeInteger(dir.fileCount) && dir.fileCount >= 0
      ? dir.fileCount
      : 0;
  const directoryCount =
    Number.isSafeInteger(dir.directoryCount) && dir.directoryCount >= 0
      ? dir.directoryCount
      : 1;
  const complete = Boolean(dir.complete);
  const estimated = Boolean(dir.estimated);
  const hasGitFile = Boolean(dir.hasGitFile);

  let sizeEvidenceKind =
    dir.sizeEvidence &&
    typeof dir.sizeEvidence === "object" &&
    VALID_EVIDENCE_KINDS.has(dir.sizeEvidence.kind)
      ? dir.sizeEvidence.kind
      : null;

  let measuredAt = isValidIsoDate(dir.measuredAt)
    ? dir.measuredAt
    : isValidIsoDate(dir.sizeEvidence?.measuredAt)
      ? dir.sizeEvidence.measuredAt
      : null;

  if (!sizeEvidenceKind || measuredAt === null) {
    const adapted = adaptLegacyDirectoryEvidence(dir, report);
    if (!sizeEvidenceKind) {
      sizeEvidenceKind = adapted.sizeEvidence.kind;
    }
    if (measuredAt === null) {
      measuredAt = adapted.sizeEvidence.measuredAt;
    }
  }

  return {
    p: dir.path,
    b: bytes,
    f: fileCount,
    c: complete,
    e: estimated,
    m: bytes === null ? null : measuredAt,
    g: hasGitFile,
    d: directoryCount,
    k: sizeEvidenceKind,
  };
}

function sanitizeOmissionArray(items) {
  if (!Array.isArray(items)) return [];
  const out = [];
  for (let i = 0; i < items.length && out.length < INDEX_MAX_LIST_ITEMS; i++) {
    const item = items[i];
    if (typeof item === "string") {
      out.push(item);
    } else if (isPlainObject(item)) {
      out.push({
        ...(typeof item.path === "string" ? { path: item.path } : {}),
        ...(typeof item.reason === "string" ? { reason: item.reason } : {}),
      });
    }
  }
  return out;
}

function sanitizeCoverage(coverage) {
  if (!isPlainObject(coverage)) return null;
  const details = Array.isArray(coverage.details)
    ? coverage.details.slice(0, INDEX_MAX_LIST_ITEMS)
    : [];
  const dropped = Array.isArray(coverage.details)
    ? Math.max(0, coverage.details.length - details.length)
    : 0;
  return {
    ...coverage,
    details,
    omittedDetailCount:
      (Number.isSafeInteger(coverage.omittedDetailCount) &&
      coverage.omittedDetailCount >= 0
        ? coverage.omittedDetailCount
        : 0) + dropped,
  };
}

export function buildIndexMetaFromReport(
  scanId,
  report,
  {
    sourceFileSize = null,
    sourceMtimeMs = null,
    sourceIno = null,
    sourceDev = null,
    sourceSha256 = null,
    recordCount,
    ndjsonBytes,
  },
) {
  const evidence = adaptLegacyReportEvidence(report);
  const coverage = sanitizeCoverage(report.coverage) || evidence.coverage;
  const options = isPlainObject(report.options)
    ? {
        operation: report.options.operation,
        ...(report.options.folderScanMode !== undefined
          ? { folderScanMode: report.options.folderScanMode }
          : {}),
        ...(report.options.folderMinBytes !== undefined
          ? { folderMinBytes: report.options.folderMinBytes }
          : {}),
        skipCloud: report.options.skipCloud !== false,
        exclusions: Array.isArray(report.options.exclusions)
          ? report.options.exclusions
              .filter((e) => typeof e === "string")
              .slice(0, 100)
          : [],
      }
    : { operation: "folder-sizes", skipCloud: true, exclusions: [] };

  return {
    version: INVENTORY_INDEX_VERSION,
    schema: INVENTORY_INDEX_SCHEMA,
    scanId,
    sourceFileSize,
    sourceMtimeMs,
    sourceIno,
    sourceDev,
    sourceSha256,
    root: report.root,
    name:
      typeof report.name === "string" && report.name
        ? report.name
        : path.basename(report.root) || report.root,
    status: typeof report.status === "string" ? report.status : "completed",
    startedAt: typeof report.startedAt === "string" ? report.startedAt : "",
    completedAt:
      typeof report.completedAt === "string" ? report.completedAt : "",
    durationMs:
      Number.isSafeInteger(report.durationMs) && report.durationMs >= 0
        ? report.durationMs
        : 0,
    totalBytes: report.totalBytes,
    fileCount:
      Number.isSafeInteger(report.fileCount) && report.fileCount >= 0
        ? report.fileCount
        : 0,
    directoryCount:
      Number.isSafeInteger(report.directoryCount) && report.directoryCount >= 0
        ? report.directoryCount
        : recordCount,
    options,
    folderSizing: isPlainObject(report.folderSizing)
      ? { ...report.folderSizing }
      : {},
    disk: isPlainObject(report.disk) ? { ...report.disk } : null,
    lifecycle:
      typeof report.lifecycle === "string"
        ? report.lifecycle
        : evidence.lifecycle,
    coverage,
    freshness: isPlainObject(report.freshness)
      ? { ...report.freshness }
      : evidence.freshness,
    sizeEvidence: isPlainObject(report.sizeEvidence)
      ? { ...report.sizeEvidence }
      : evidence.sizeEvidence,
    policyKey:
      typeof report.policyKey === "string" ? report.policyKey : null,
    volumeId: typeof report.volumeId === "string" ? report.volumeId : null,
    rootDirId:
      typeof report.rootDirId === "string" ? report.rootDirId : null,
    skipped: sanitizeOmissionArray(report.skipped),
    errors: sanitizeOmissionArray(report.errors),
    notices: sanitizeOmissionArray(report.notices),
    recordCount,
    ndjsonBytes,
  };
}

export async function publishIndexFiles({
  dataDir,
  scanId,
  ndjsonTempPath,
  metaPayload,
}) {
  const intelDir = intelligenceDirPath(dataDir);
  await mkdir(intelDir, { recursive: true });
  const finalNdjson = indexRecordsPath(dataDir, scanId);
  const finalMeta = indexMetaPath(dataDir, scanId);
  const metaTempPath = `${finalMeta}.${randomUUID()}.tmp`;
  let metaWritten = false;
  let ndjsonRenamed = false;
  let metaRenamed = false;

  try {
    const metaBytes = Buffer.from(JSON.stringify(metaPayload), "utf8");
    const metaHandle = await open(metaTempPath, "wx", 0o600);
    try {
      await metaHandle.writeFile(metaBytes);
      await metaHandle.sync();
      metaWritten = true;
    } finally {
      await metaHandle.close();
    }

    await rename(ndjsonTempPath, finalNdjson);
    ndjsonRenamed = true;
    await rename(metaTempPath, finalMeta);
    metaRenamed = true;
    invalidateScanCache(dataDir, scanId);
  } finally {
    if (!ndjsonRenamed && ndjsonTempPath) {
      await rm(ndjsonTempPath, { force: true }).catch(() => {});
    }
    if (!metaRenamed && (metaWritten || metaTempPath)) {
      await rm(metaTempPath, { force: true }).catch(() => {});
    }
  }
}

export async function writeInventoryIndexFromScan(dataDir, result) {
  if (
    !isPlainObject(result) ||
    !isValidScanId(result.id) ||
    result.options?.operation !== "folder-sizes" ||
    result.folderSizing?.accountingVersion !== 2 ||
    !Array.isArray(result.directories) ||
    typeof result.root !== "string" ||
    !result.root ||
    !Number.isSafeInteger(result.totalBytes) ||
    result.totalBytes < 0
  ) {
    throw indexError(
      "Cannot build inventory index for unsupported scan payload.",
      "UNSUPPORTED_REPORT",
      400,
    );
  }

  const scanId = result.id;
  const intelDir = intelligenceDirPath(dataDir);
  await mkdir(intelDir, { recursive: true });

  const ndjsonTempPath = `${indexRecordsPath(dataDir, scanId)}.${randomUUID()}.tmp`;
  let ndjsonBytes = 0;
  let recordCount = 0;
  let written = false;

  const handle = await open(ndjsonTempPath, "wx", 0o600);
  try {
    let buffer = "";
    const flushChunk = async () => {
      if (!buffer) return;
      const bytes = Buffer.from(buffer, "utf8");
      buffer = "";
      let offset = 0;
      while (offset < bytes.length) {
        const res = await handle.write(bytes, offset, bytes.length - offset);
        offset += res.bytesWritten;
      }
      ndjsonBytes += bytes.length;
    };

    for (let i = 0; i < result.directories.length; i++) {
      const record = buildIndexRecordFromDir(result.directories[i], result);
      buffer += JSON.stringify(record) + "\n";
      recordCount += 1;
      if (buffer.length >= 65536) {
        await flushChunk();
      }
    }
    await flushChunk();
    await handle.sync();
    written = true;
  } finally {
    await handle.close();
    if (!written) {
      await rm(ndjsonTempPath, { force: true }).catch(() => {});
    }
  }

  let sourceFileSize = null;
  let sourceMtimeMs = null;
  let sourceIno = null;
  let sourceDev = null;
  try {
    const reportSt = await stat(reportFilePath(dataDir, scanId));
    if (reportSt.isFile()) {
      sourceFileSize = reportSt.size;
      sourceMtimeMs = reportSt.mtimeMs;
      sourceIno = String(reportSt.ino);
      sourceDev = String(reportSt.dev);
    }
  } catch (err) {
    if (err?.code !== "ENOENT") {
      await rm(ndjsonTempPath, { force: true }).catch(() => {});
      throw err;
    }
  }

  const metaPayload = buildIndexMetaFromReport(scanId, result, {
    sourceFileSize,
    sourceMtimeMs,
    sourceIno,
    sourceDev,
    sourceSha256: null,
    recordCount,
    ndjsonBytes,
  });

  await publishIndexFiles({
    dataDir,
    scanId,
    ndjsonTempPath,
    metaPayload,
  });

  return metaPayload;
}

function isValidIndexMetaStructure(meta, scanId) {
  return Boolean(
    isPlainObject(meta) &&
      meta.version === INVENTORY_INDEX_VERSION &&
      meta.schema === INVENTORY_INDEX_SCHEMA &&
      meta.scanId === scanId &&
      typeof meta.root === "string" &&
      meta.root.length > 0 &&
      Number.isSafeInteger(meta.totalBytes) &&
      meta.totalBytes >= 0 &&
      Number.isSafeInteger(meta.recordCount) &&
      meta.recordCount >= 0 &&
      Number.isSafeInteger(meta.ndjsonBytes) &&
      meta.ndjsonBytes >= 0 &&
      isPlainObject(meta.options) &&
      meta.options.operation === "folder-sizes" &&
      isPlainObject(meta.folderSizing) &&
      meta.folderSizing.accountingVersion === 2,
  );
}

async function inspectReportFileStat(dataDir, scanId) {
  const rPath = reportFilePath(dataDir, scanId);
  let lst;
  try {
    lst = await lstat(rPath, { bigint: true });
  } catch (err) {
    if (err?.code === "ENOENT") return null;
    throw indexError(
      "Saved report could not be inspected.",
      "UNREADABLE_REPORT",
      400,
    );
  }
  if (lst.isSymbolicLink() || !lst.isFile() || lst.nlink !== 1n) {
    throw indexError(
      "Saved report must be a singly-linked regular file.",
      "UNREADABLE_REPORT",
      400,
    );
  }
  return await stat(rPath);
}

export async function inspectInventoryIndexState(dataDir, scanId) {
  const metaFile = indexMetaPath(dataDir, scanId);
  const ndjsonFile = indexRecordsPath(dataDir, scanId);
  const reportStat = await inspectReportFileStat(dataDir, scanId);

  let metaLstat;
  try {
    metaLstat = await lstat(metaFile, { bigint: true });
  } catch (err) {
    if (err?.code === "ENOENT") {
      return { status: "missing", reportStat };
    }
    throw indexError(
      "Inventory index metadata is inaccessible.",
      "INDEX_UNAVAILABLE",
      500,
    );
  }
  if (metaLstat.isSymbolicLink() || !metaLstat.isFile() || metaLstat.nlink !== 1n) {
    throw indexError(
      "Inventory index metadata is unsafe or not a regular file.",
      "INDEX_UNAVAILABLE",
      500,
    );
  }
  if (metaLstat.size > 16n * 1024n * 1024n) {
    throw indexError(
      "Inventory index metadata exceeds size budget.",
      "INDEX_UNAVAILABLE",
      500,
    );
  }

  let metaStat;
  let ndjsonLstat;
  let ndjsonStat;
  try {
    metaStat = await stat(metaFile);
    ndjsonLstat = await lstat(ndjsonFile, { bigint: true });
    ndjsonStat = await stat(ndjsonFile);
  } catch {
    throw indexError(
      "Inventory index records file is missing or inaccessible.",
      "INDEX_UNAVAILABLE",
      500,
    );
  }
  if (
    ndjsonLstat.isSymbolicLink() ||
    !ndjsonLstat.isFile() ||
    ndjsonLstat.nlink !== 1n
  ) {
    throw indexError(
      "Inventory index records file is unsafe or not a regular file.",
      "INDEX_UNAVAILABLE",
      500,
    );
  }

  const versionTag = [
    metaStat.size,
    metaStat.mtimeMs,
    ndjsonStat.size,
    ndjsonStat.mtimeMs,
    reportStat ? reportStat.size : "none",
    reportStat ? reportStat.mtimeMs : "none",
  ].join(":");

  const resolvedDir = path.resolve(dataDir);
  const cacheKey = `${resolvedDir}\0${scanId}\0meta`;
  const cached = cacheGet(cacheKey, versionTag);
  if (cached) {
    return { status: "valid", meta: cached, versionTag, reportStat };
  }

  let parsed;
  try {
    const raw = await readFile(metaFile, "utf8");
    parsed = JSON.parse(raw);
  } catch {
    throw indexError(
      "Inventory index metadata is corrupt or unreadable.",
      "INDEX_UNAVAILABLE",
      500,
    );
  }

  if (!isValidIndexMetaStructure(parsed, scanId)) {
    throw indexError(
      "Inventory index metadata schema or version is invalid.",
      "INDEX_UNAVAILABLE",
      500,
    );
  }

  if (ndjsonStat.size !== parsed.ndjsonBytes) {
    throw indexError(
      "Inventory index records file size does not match metadata.",
      "INDEX_UNAVAILABLE",
      500,
    );
  }

  if (reportStat) {
    if (
      parsed.sourceFileSize !== reportStat.size ||
      parsed.sourceMtimeMs !== reportStat.mtimeMs
    ) {
      return {
        status: "stale",
        meta: parsed,
        versionTag,
        reportStat,
      };
    }
  }

  cacheSet(cacheKey, parsed, versionTag);
  return { status: "valid", meta: parsed, versionTag, reportStat };
}

export async function readInventoryIndexMeta(dataDir, scanId) {
  const inspected = await inspectInventoryIndexState(dataDir, scanId);
  if (inspected.status === "missing") {
    throw indexError(
      "Inventory index is unavailable for this scan.",
      "INDEX_UNAVAILABLE",
      500,
    );
  }
  if (inspected.status === "stale") {
    throw indexError(
      "Inventory index does not match the saved report.",
      "INDEX_UNAVAILABLE",
      500,
    );
  }
  return inspected.meta;
}

async function spawnChildWorker(scriptPath, { owner, args = [] } = {}) {
  if (owner?.spawnOwnedChild) {
    return await owner.spawnOwnedChild(scriptPath, args, {
      execArgv: [WORKER_OLD_SPACE_ARG],
    });
  }
  const child = spawn(
    process.execPath,
    [WORKER_OLD_SPACE_ARG, scriptPath, ...args],
    {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    },
  );
  let exited = false;
  const exitPromise = new Promise((resolve) => {
    child.once("exit", (code, signal) => {
      exited = true;
      resolve({ code, signal });
    });
    child.once("error", () => {
      exited = true;
      resolve({ code: 1, signal: null });
    });
  });
  return {
    get pid() {
      return child.pid;
    },
    get exited() {
      return exited;
    },
    stdin: child.stdin,
    stdout: child.stdout,
    stderr: child.stderr,
    exitPromise,
    kill(sig) {
      try {
        return child.kill(sig);
      } catch {
        return false;
      }
    },
  };
}

function sendNdjsonFrame(stream, frame) {
  if (!stream || stream.destroyed || stream.writableEnded) return false;
  try {
    stream.write(JSON.stringify(frame) + "\n");
    return true;
  } catch {
    return false;
  }
}

async function runSingleShotWorker({
  scriptPath,
  payload,
  owner,
  signal,
  admitKind,
  resourceId,
}) {
  if (signal?.aborted) {
    throw indexError("Operation cancelled.", "ABORTED", 409);
  }

  let child = null;
  let aborted = false;
  let resolveDrained;
  const drainedPromise = new Promise((resolve) => {
    resolveDrained = resolve;
  });

  const abortWorker = () => {
    if (aborted) return;
    aborted = true;
    if (child && !child.exited) {
      sendNdjsonFrame(child.stdin, { id: payload.id, type: "abort" });
      child.kill("SIGTERM");
    }
  };

  const admission = owner?.admit
    ? owner.admit(admitKind, resourceId, abortWorker, drainedPromise)
    : null;

  signal?.addEventListener("abort", abortWorker, { once: true });

  try {
    child = await spawnChildWorker(scriptPath, { owner });
    if (aborted) {
      abortWorker();
      await child.exitPromise.catch(() => {});
      throw indexError("Operation cancelled.", "ABORTED", 409);
    }

    const result = await new Promise((resolve, reject) => {
      let settled = false;
      let stdoutBuf = "";
      let stderrBuf = "";

      const finishReject = (err) => {
        if (settled) return;
        settled = true;
        reject(err);
      };
      const finishResolve = (val) => {
        if (settled) return;
        settled = true;
        resolve(val);
      };

      child.stdout.on("data", (chunk) => {
        stdoutBuf += chunk.toString("utf8");
        let nl;
        while ((nl = stdoutBuf.indexOf("\n")) >= 0) {
          const line = stdoutBuf.slice(0, nl).replace(/\r$/, "");
          stdoutBuf = stdoutBuf.slice(nl + 1);
          if (!line.trim()) continue;
          let msg;
          try {
            msg = JSON.parse(line);
          } catch {
            finishReject(
              indexError(
                "Worker emitted invalid response framing.",
                "INDEX_UNAVAILABLE",
                500,
              ),
            );
            abortWorker();
            return;
          }
          if (msg.type === "done") {
            finishResolve(msg.result);
            return;
          }
          if (msg.type === "error") {
            finishReject(
              indexError(
                msg.error || "Index worker failed.",
                msg.code || "INDEX_UNAVAILABLE",
                msg.status || 500,
              ),
            );
            return;
          }
        }
      });

      child.stderr.on("data", (chunk) => {
        if (stderrBuf.length < 4096) {
          stderrBuf += chunk
            .toString("utf8")
            .slice(0, 4096 - stderrBuf.length);
        }
      });
      child.stdin.on("error", () => {});
      child.stdout.on("error", () => {});

      void child.exitPromise.then(({ code }) => {
        if (settled) return;
        if (aborted) {
          finishReject(indexError("Operation cancelled.", "ABORTED", 409));
        } else {
          finishReject(
            indexError(
              stderrBuf.trim() ||
                `Index worker exited before completing (${code ?? "signal"}).`,
              "INDEX_UNAVAILABLE",
              500,
            ),
          );
        }
      });

      sendNdjsonFrame(child.stdin, payload);
    });

    await child.exitPromise.catch(() => {});
    return result;
  } finally {
    signal?.removeEventListener("abort", abortWorker);
    if (child && !child.exited) {
      child.kill("SIGTERM");
      await child.exitPromise.catch(() => {});
    }
    admission?.release();
    resolveDrained();
  }
}

const inflightImports = new Map();

export async function ensureInventoryIndex(
  dataDir,
  scanId,
  { owner, signal } = {},
) {
  if (!isValidScanId(scanId)) {
    throw indexError("Choose a valid scan identifier.", "INVALID_SCAN_ID", 400);
  }
  const resolvedDir = path.resolve(dataDir);
  const inspected = await inspectInventoryIndexState(resolvedDir, scanId);
  if (inspected.status === "valid") {
    return inspected.meta;
  }

  if (inspected.status === "missing" && !inspected.reportStat) {
    // Check if interrupted index temp files exist with no source report.
    try {
      const intelEntries = await (
        await import("node:fs/promises")
      ).readdir(intelligenceDirPath(resolvedDir));
      const hasPartialIndex = intelEntries.some(
        (name) =>
          name.startsWith(`${scanId}.index.`) &&
          (name.endsWith(".tmp") || name.endsWith(".ndjson")),
      );
      if (hasPartialIndex) {
        throw indexError(
          "Inventory index is incomplete and the source report is missing.",
          "INDEX_UNAVAILABLE",
          500,
        );
      }
    } catch (err) {
      if (err?.code === "INDEX_UNAVAILABLE") throw err;
    }
    throw indexError(
      "Saved report is unavailable. Choose another scan or start a new scan.",
      "NOT_FOUND",
      404,
    );
  }

  const key = `${resolvedDir}\0${scanId}`;
  let pending = inflightImports.get(key);
  if (!pending) {
    pending = (async () => {
      try {
        // Re-check inside coalesced lock in case another writer just finished.
        const current = await inspectInventoryIndexState(resolvedDir, scanId);
        if (current.status === "valid") {
          return current.meta;
        }
        const meta = await runSingleShotWorker({
          scriptPath: INDEX_WORKER_PATH,
          payload: {
            id: randomUUID(),
            mode: "import",
            dataDir: resolvedDir,
            scanId,
          },
          owner,
          signal,
          admitKind: "index-import",
          resourceId: scanId,
        });
        invalidateScanCache(resolvedDir, scanId);
        return meta;
      } finally {
        inflightImports.delete(key);
      }
    })();
    inflightImports.set(key, pending);
  }
  return await pending;
}

export async function queryIndex(
  dataDir,
  scanId,
  {
    mode,
    queryType,
    roots,
    routineId,
    generatedNames,
    paths,
    minimumBytes,
    maxDirectories,
    exclusions,
    skipCloud,
    targetPath,
    path: pathArg,
    owner,
    signal,
    noCache = false,
  } = {},
) {
  const effectiveQueryType = queryType || mode;
  if (!effectiveQueryType || typeof effectiveQueryType !== "string") {
    throw indexError("Query type is required.", "INVALID_REQUEST", 400);
  }
  const resolvedDir = path.resolve(dataDir);
  const inspected = await inspectInventoryIndexState(resolvedDir, scanId);
  if (inspected.status !== "valid") {
    throw indexError(
      inspected.status === "stale"
        ? "Inventory index does not match the saved report."
        : "Inventory index is unavailable for this scan.",
      "INDEX_UNAVAILABLE",
      500,
    );
  }

  const queryParams = {
    queryType: effectiveQueryType,
    ...(roots !== undefined ? { roots } : {}),
    ...(routineId !== undefined ? { routineId } : {}),
    ...(generatedNames !== undefined ? { generatedNames } : {}),
    ...(paths !== undefined ? { paths } : {}),
    ...(minimumBytes !== undefined ? { minimumBytes } : {}),
    ...(maxDirectories !== undefined ? { maxDirectories } : {}),
    ...(exclusions !== undefined ? { exclusions } : {}),
    ...(skipCloud !== undefined ? { skipCloud } : {}),
    ...(targetPath !== undefined
      ? { targetPath }
      : pathArg !== undefined
        ? { targetPath: pathArg }
        : {}),
  };

  const cacheKey = `${resolvedDir}\0${scanId}\0q:${canonicalCacheValue(queryParams)}`;
  if (!noCache) {
    const cached = cacheGet(cacheKey, inspected.versionTag);
    if (cached) {
      return cached;
    }
  }

  const result = await runSingleShotWorker({
    scriptPath: INDEX_WORKER_PATH,
    payload: {
      id: randomUUID(),
      mode: "query",
      dataDir: resolvedDir,
      scanId,
      ...queryParams,
    },
    owner,
    signal,
    admitKind: "index-query",
    resourceId: `${scanId}:${effectiveQueryType}`,
  });

  if (!noCache) {
    cacheSet(cacheKey, result, inspected.versionTag);
  }
  return result;
}

export async function lookupDirectoryInIndex(
  dataDir,
  scanId,
  targetPath,
  { owner, signal } = {},
) {
  return await queryIndex(dataDir, scanId, {
    queryType: "lookup-directory",
    targetPath,
    owner,
    signal,
  });
}

export async function lookupPathInIndex(
  dataDir,
  scanId,
  targetPath,
  { owner, signal } = {},
) {
  return await queryIndex(dataDir, scanId, {
    queryType: "lookup-path",
    targetPath,
    owner,
    signal,
  });
}

function waitForStreamDrainOrClose(res) {
  return new Promise((resolve) => {
    const cleanup = () => {
      res.off("drain", onDone);
      res.off("close", onDone);
      res.off("error", onDone);
    };
    const onDone = () => {
      cleanup();
      resolve();
    };
    res.once("drain", onDone);
    res.once("close", onDone);
    res.once("error", onDone);
  });
}

async function runStreamingReportWorker({
  dataDir,
  scanId,
  mode,
  wrapExport = false,
  owner,
  req,
  res,
  signal,
  chunkBytes,
  sortChunkRows,
  sortChunkBytes,
}) {
  if (!isValidScanId(scanId)) {
    throw indexError("Choose a valid scan identifier.", "INVALID_SCAN_ID", 400);
  }
  if (signal?.aborted) {
    throw indexError("Request aborted.", "ABORTED", 409);
  }

  const reqId = randomUUID();
  let child = null;
  let aborted = false;
  let headersSent = false;
  let resolveDrained;
  const drainedPromise = new Promise((resolve) => {
    resolveDrained = resolve;
  });

  const abortWorker = () => {
    if (aborted) return;
    aborted = true;
    if (child && !child.exited) {
      sendNdjsonFrame(child.stdin, { id: reqId, type: "abort" });
      child.kill("SIGTERM");
    }
  };

  const admission = owner?.admit
    ? owner.admit("report-stream", `${scanId}:${mode}`, abortWorker, drainedPromise)
    : null;

  const onResClose = () => {
    if (!res.writableFinished) {
      abortWorker();
    }
  };
  const onReqAborted = () => abortWorker();

  signal?.addEventListener("abort", abortWorker, { once: true });
  res.on("close", onResClose);
  req?.on?.("aborted", onReqAborted);

  try {
    child = await spawnChildWorker(REPORT_WORKER_PATH, { owner });
    if (aborted) {
      abortWorker();
      await child.exitPromise.catch(() => {});
      throw indexError("Request aborted.", "ABORTED", 409);
    }

    await new Promise((resolve, reject) => {
      let settled = false;
      let stdoutBuf = "";
      let stderrBuf = "";
      let writeChain = Promise.resolve();

      const finishReject = (err) => {
        if (settled) return;
        settled = true;
        if (headersSent && !res.destroyed) {
          res.destroy();
        }
        if (headersSent) {
          resolve();
        } else {
          reject(err);
        }
      };

      const finishResolve = () => {
        if (settled) return;
        settled = true;
        resolve();
      };

      const processMessage = async (msg) => {
        if (settled || aborted) return;
        if (msg.type === "headers") {
          if (!headersSent && !res.headersSent && !res.destroyed) {
            headersSent = true;
            res.writeHead(200, msg.headers || { "Content-Type": "application/json" });
          }
          sendNdjsonFrame(child.stdin, { id: reqId, type: "ack" });
          return;
        }
        if (msg.type === "chunk") {
          if (aborted || res.destroyed || res.writableEnded) {
            abortWorker();
            return;
          }
          const ok = res.write(msg.data, "utf8");
          if (!ok) {
            await waitForStreamDrainOrClose(res);
          }
          if (!aborted && !res.destroyed && !res.writableEnded) {
            sendNdjsonFrame(child.stdin, { id: reqId, type: "ack" });
          } else {
            abortWorker();
          }
          return;
        }
        if (msg.type === "end") {
          if (!res.destroyed && !res.writableEnded) {
            await new Promise((done) => res.end(done));
          }
          finishResolve();
          return;
        }
        if (msg.type === "error") {
          finishReject(
            indexError(
              msg.error || "Report streaming failed.",
              msg.code || "UNREADABLE_REPORT",
              msg.status || 500,
            ),
          );
        }
      };

      child.stdout.on("data", (chunk) => {
        stdoutBuf += chunk.toString("utf8");
        let nl;
        while ((nl = stdoutBuf.indexOf("\n")) >= 0) {
          const line = stdoutBuf.slice(0, nl).replace(/\r$/, "");
          stdoutBuf = stdoutBuf.slice(nl + 1);
          if (!line.trim()) continue;
          let msg;
          try {
            msg = JSON.parse(line);
          } catch {
            writeChain = writeChain.then(() => {
              finishReject(
                indexError(
                  "Report worker emitted malformed output.",
                  "INTERNAL_ERROR",
                  500,
                ),
              );
              abortWorker();
            });
            return;
          }
          writeChain = writeChain.then(() => processMessage(msg)).catch((err) => {
            finishReject(err);
            abortWorker();
          });
        }
      });

      child.stderr.on("data", (chunk) => {
        if (stderrBuf.length < 4096) {
          stderrBuf += chunk
            .toString("utf8")
            .slice(0, 4096 - stderrBuf.length);
        }
      });
      child.stdin.on("error", () => {});
      child.stdout.on("error", () => {});

      void child.exitPromise.then(({ code }) => {
        writeChain = writeChain.then(() => {
          if (settled) return;
          if (aborted) {
            if (headersSent) {
              if (!res.destroyed) res.destroy();
              finishResolve();
            } else {
              finishReject(indexError("Request aborted.", "ABORTED", 409));
            }
          } else {
            finishReject(
              indexError(
                stderrBuf.trim() ||
                  `Report worker exited unexpectedly (${code ?? "signal"}).`,
                "INTERNAL_ERROR",
                500,
              ),
            );
          }
        });
      });

      sendNdjsonFrame(child.stdin, {
        id: reqId,
        mode,
        dataDir: path.resolve(dataDir),
        scanId,
        wrapExport: Boolean(wrapExport),
        ...(chunkBytes !== undefined ? { chunkBytes } : {}),
        ...(sortChunkRows !== undefined ? { sortChunkRows } : {}),
        ...(sortChunkBytes !== undefined ? { sortChunkBytes } : {}),
      });
    });

    await child.exitPromise.catch(() => {});
  } finally {
    signal?.removeEventListener("abort", abortWorker);
    res.off("close", onResClose);
    req?.off?.("aborted", onReqAborted);
    if (child && !child.exited) {
      child.kill("SIGTERM");
      await child.exitPromise.catch(() => {});
    }
    admission?.release();
    resolveDrained();
  }
}

export async function streamReportFromWorker({
  dataDir,
  scanId,
  wrapExport = false,
  owner,
  req,
  res,
  signal,
  chunkBytes,
}) {
  return await runStreamingReportWorker({
    dataDir,
    scanId,
    mode: wrapExport ? "export-json" : "get-report",
    wrapExport,
    owner,
    req,
    res,
    signal,
    chunkBytes,
  });
}

export async function streamCsvFromWorker({
  dataDir,
  scanId,
  owner,
  req,
  res,
  signal,
  chunkBytes,
  sortChunkRows,
  sortChunkBytes,
}) {
  await ensureInventoryIndex(dataDir, scanId, { owner, signal });
  return await runStreamingReportWorker({
    dataDir,
    scanId,
    mode: "export-csv",
    owner,
    req,
    res,
    signal,
    chunkBytes,
    sortChunkRows,
    sortChunkBytes,
  });
}
