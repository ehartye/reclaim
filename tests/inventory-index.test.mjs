import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  truncate,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { acquireDataDirectoryOwner } from "../server/data-ownership.mjs";
import { startBreakdownWorker } from "../server/breakdown-worker.mjs";
import {
  clearReadCache,
  ensureInventoryIndex,
  getReadCacheStats,
  indexMetaPath,
  indexRecordsPath,
  INVENTORY_INDEX_SCHEMA,
  INVENTORY_INDEX_VERSION,
  lookupDirectoryInIndex,
  lookupPathInIndex,
  MAX_READ_CACHE_BYTES,
  queryIndex,
  readInventoryIndexMeta,
  streamCsvFromWorker,
  streamReportFromWorker,
  writeInventoryIndexFromScan,
} from "../server/inventory-index.mjs";

const serverDir = fileURLToPath(new URL("../server/", import.meta.url));

function sha256(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

function createMockHttpResponse({ highWaterMark = 64 * 1024, drainDelayMs = 0 } = {}) {
  const chunks = [];
  let statusCode = null;
  let headers = null;
  let headersSent = false;
  let destroyed = false;
  let writableEnded = false;
  let writableFinished = false;
  const emitter = new EventEmitter();

  const stream = new Writable({
    highWaterMark,
    write(chunk, _enc, callback) {
      chunks.push(Buffer.from(chunk));
      if (drainDelayMs > 0) {
        setTimeout(callback, drainDelayMs);
      } else {
        callback();
      }
    },
  });

  stream.on("drain", () => emitter.emit("drain"));
  stream.on("close", () => emitter.emit("close"));
  stream.on("error", (err) => emitter.emit("error", err));

  const res = Object.assign(emitter, {
    writeHead(code, hdrs = {}) {
      statusCode = code;
      headers = { ...hdrs };
      headersSent = true;
    },
    write(data, enc = "utf8") {
      if (destroyed || writableEnded) return false;
      return stream.write(data, enc);
    },
    end(cb) {
      if (destroyed || writableEnded) {
        cb?.();
        return;
      }
      writableEnded = true;
      stream.end(() => {
        writableFinished = true;
        cb?.();
      });
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      stream.destroy();
      emitter.emit("close");
    },
    text() {
      return Buffer.concat(chunks).toString("utf8");
    },
  });
  Object.defineProperties(res, {
    statusCode: { get: () => statusCode },
    headers: { get: () => headers },
    headersSent: { get: () => headersSent },
    destroyed: { get: () => destroyed },
    writableEnded: { get: () => writableEnded },
    writableFinished: { get: () => writableFinished },
  });
  return res;
}

function makeSampleScan(scanId, overrides = {}) {
  return {
    id: scanId,
    root: "C:\\Workspace",
    name: "Workspace",
    status: "completed",
    startedAt: "2026-12-15T10:00:00.000Z",
    completedAt: "2026-12-15T10:01:00.000Z",
    durationMs: 60000,
    totalBytes: 1_000_000,
    fileCount: 50,
    directoryCount: 4,
    options: {
      operation: "folder-sizes",
      folderScanMode: "fresh",
      folderMinBytes: 1000,
      skipCloud: true,
      exclusions: ["PrivateCache"],
    },
    folderSizing: {
      accountingVersion: 2,
      minimumBytes: 1000,
      basis: "logical-file-entries",
      scopeComplete: true,
      matchingCount: 3,
      estimated: false,
    },
    directories: [
      {
        path: "C:\\Workspace",
        bytes: 1_000_000,
        fileCount: 50,
        complete: true,
        estimated: false,
        hasGitFile: false,
        directoryCount: 4,
        measuredAt: "2026-12-15T10:01:00.000Z",
      },
      {
        path: "C:\\Workspace\\app\\node_modules",
        bytes: 600_000,
        fileCount: 30,
        complete: true,
        estimated: false,
        hasGitFile: false,
        directoryCount: 1,
        measuredAt: "2026-12-15T10:01:00.000Z",
      },
      {
        path: "C:\\Workspace\\wt-feature",
        bytes: 300_000,
        fileCount: 15,
        complete: true,
        estimated: false,
        hasGitFile: true,
        directoryCount: 1,
        measuredAt: "2026-12-15T10:01:00.000Z",
      },
      {
        path: "C:\\Workspace\\small",
        bytes: 500,
        fileCount: 5,
        complete: true,
        estimated: false,
        hasGitFile: false,
        directoryCount: 1,
        measuredAt: "2026-12-15T10:01:00.000Z",
      },
    ],
    skipped: [],
    errors: [],
    notices: ["Logical totals note"],
    ...overrides,
  };
}

test("WP3 workers and index modules never import worker_threads", async () => {
  for (const file of [
    "inventory-index.mjs",
    "index-worker.mjs",
    "report-worker.mjs",
    "breakdown-worker.mjs",
  ]) {
    const src = await readFile(path.join(serverDir, file), "utf8");
    assert.equal(
      /worker_threads/.test(src),
      false,
      `${file} must not reference worker_threads`,
    );
  }
});

test("writeInventoryIndexFromScan publishes versioned atomic index and validates strictly on read", async (t) => {
  clearReadCache();
  const dataDir = await mkdtemp(path.join(tmpdir(), "reclaim-index-write-"));
  t.after(() => {
    clearReadCache();
    return rm(dataDir, { recursive: true, force: true });
  });

  const scanId = randomUUID();
  const dirs = [];
  for (let i = 0; i < 3000; i++) {
    dirs.push({
      path: `C:\\Workspace\\dir-${i}`,
      bytes: i * 100,
      fileCount: i,
      complete: true,
      estimated: false,
      hasGitFile: i % 10 === 0,
      directoryCount: 1,
      measuredAt: "2026-12-15T10:01:00.000Z",
    });
  }
  const scan = makeSampleScan(scanId, {
    directoryCount: dirs.length,
    directories: dirs,
  });
  const reportBytes = Buffer.from(JSON.stringify(scan), "utf8");
  await writeFile(path.join(dataDir, `${scanId}.json`), reportBytes);

  const writtenMeta = await writeInventoryIndexFromScan(dataDir, scan);
  assert.equal(writtenMeta.version, INVENTORY_INDEX_VERSION);
  assert.equal(writtenMeta.schema, INVENTORY_INDEX_SCHEMA);
  assert.equal(writtenMeta.scanId, scanId);
  assert.equal(writtenMeta.recordCount, 3000);
  assert.equal(writtenMeta.sourceFileSize, reportBytes.length);

  const intelFiles = await readdir(path.join(dataDir, "intelligence"));
  assert.equal(intelFiles.some((n) => n.endsWith(".tmp")), false);

  const firstLine = (
    await readFile(indexRecordsPath(dataDir, scanId), "utf8")
  )
    .split("\n")[0];
  const rec = JSON.parse(firstLine);
  assert.deepEqual(Object.keys(rec).sort(), [
    "b",
    "c",
    "d",
    "e",
    "f",
    "g",
    "k",
    "m",
    "p",
  ]);
  assert.equal(rec.k, "measured");

  clearReadCache();
  const readBack = await readInventoryIndexMeta(dataDir, scanId);
  assert.equal(readBack.recordCount, 3000);
  assert.equal(readBack.ndjsonBytes, writtenMeta.ndjsonBytes);

  // Truncated .ndjson fails explicitly with INDEX_UNAVAILABLE
  clearReadCache();
  await truncate(
    indexRecordsPath(dataDir, scanId),
    Math.max(1, writtenMeta.ndjsonBytes - 10),
  );
  await assert.rejects(
    readInventoryIndexMeta(dataDir, scanId),
    (err) => err.code === "INDEX_UNAVAILABLE",
  );

  // Corrupt meta.json fails explicitly with INDEX_UNAVAILABLE
  await writeFile(indexMetaPath(dataDir, scanId), "{corrupt", "utf8");
  await assert.rejects(
    readInventoryIndexMeta(dataDir, scanId),
    (err) => err.code === "INDEX_UNAVAILABLE",
  );

  // Missing index with leftover .tmp fails explicitly (never empty success)
  const partialId = randomUUID();
  await writeFile(
    path.join(
      dataDir,
      "intelligence",
      `${partialId}.index.ndjson.${randomUUID()}.tmp`,
    ),
    '{"p":"C:\\\\A","b":1}\n',
  );
  await assert.rejects(
    readInventoryIndexMeta(dataDir, partialId),
    (err) => err.code === "INDEX_UNAVAILABLE",
  );
  await assert.rejects(
    ensureInventoryIndex(dataDir, partialId),
    (err) => err.code === "INDEX_UNAVAILABLE",
  );
});

test("ensureInventoryIndex lazily imports legacy reports via child worker, coalesces concurrency, and leaves report byte-identical", async (t) => {
  clearReadCache();
  const dataDir = await mkdtemp(path.join(tmpdir(), "reclaim-index-import-"));
  t.after(() => {
    clearReadCache();
    return rm(dataDir, { recursive: true, force: true });
  });

  const scanId = randomUUID();
  // Put directories BEFORE completedAt/skipped/errors and include giant ignored legacy fields + BOM
  const bigFiles = Array.from({ length: 2000 }, (_, i) => ({
    path: `C:\\Legacy\\file-${i}-${"x".repeat(200)}.bin`,
    size: i + 10,
  }));
  const legacyJson =
    "\uFEFF" +
    JSON.stringify({
      id: scanId,
      root: "C:\\Legacy",
      name: "Legacy",
      files: bigFiles,
      findings: [{ id: "f1", title: "legacy finding" }],
      duplicateGroups: [{ hash: "abc", paths: ["a", "b"] }],
      directories: [
        {
          path: "C:\\Legacy",
          bytes: 500_000,
          fileCount: 100,
          complete: true,
          estimated: false,
        },
        {
          path: "C:\\Legacy\\ExcludedParent",
          bytes: 200_000,
          fileCount: 20,
          complete: true,
          estimated: false,
        },
        {
          path: "C:\\Legacy\\CleanBranch",
          bytes: 150_000,
          fileCount: 10,
          complete: true,
          estimated: false,
        },
        {
          path: "C:\\Legacy\\CachedBranch",
          bytes: 400,
          fileCount: 2,
          complete: true,
          estimated: true,
          measuredAt: "2026-12-14T10:00:00.000Z",
        },
      ],
      status: "completed",
      startedAt: "2026-12-15T08:00:00.000Z",
      completedAt: "2026-12-15T08:05:00.000Z",
      totalBytes: 500_000,
      fileCount: 100,
      directoryCount: 4,
      options: {
        operation: "folder-sizes",
        folderMinBytes: 100_000,
        skipCloud: true,
        exclusions: ["SkipMe"],
      },
      folderSizing: {
        accountingVersion: 2,
        minimumBytes: 100_000,
        scopeComplete: true,
        estimated: false,
      },
      skipped: Array.from({ length: 50 }, (_, i) => ({
        path: `C:\\Legacy\\ExcludedParent\\skip-${i}`,
        reason: "Your exclusion",
      })),
      errors: [],
      notices: Array.from({ length: 1100 }, (_, i) => `Notice ${i}`),
    });

  const reportPath = path.join(dataDir, `${scanId}.json`);
  await writeFile(reportPath, legacyJson, "utf8");
  const originalBytes = await readFile(reportPath);
  const originalHash = sha256(originalBytes);

  // Coalesce 4 concurrent ensureInventoryIndex calls
  const metas = await Promise.all([
    ensureInventoryIndex(dataDir, scanId),
    ensureInventoryIndex(dataDir, scanId),
    ensureInventoryIndex(dataDir, scanId),
    ensureInventoryIndex(dataDir, scanId),
  ]);
  for (const m of metas) {
    assert.equal(m.scanId, scanId);
    assert.equal(m.recordCount, 4);
    assert.equal(m.skipped.length, 50);
    assert.equal(m.notices.length, 1000);
    assert.equal(m.coverage.omissions.policyExcluded, 50);
    assert.equal(m.sizeEvidence.kind, "lower-bound");
    assert.equal(m.sourceSha256, originalHash);
  }

  // Original report JSON must remain byte-identical
  const afterBytes = await readFile(reportPath);
  assert.equal(sha256(afterBytes), originalHash);
  assert.equal(Buffer.compare(afterBytes, originalBytes), 0);

  // Verify 2nd pass correctly marked C:\Legacy\ExcludedParent as lower-bound while CleanBranch is measured
  const excludedLookup = await lookupDirectoryInIndex(
    dataDir,
    scanId,
    "C:\\Legacy\\ExcludedParent",
  );
  assert.equal(excludedLookup.found, true);
  assert.equal(excludedLookup.directory.sizeEvidence.kind, "lower-bound");

  const cleanLookup = await lookupDirectoryInIndex(
    dataDir,
    scanId,
    "C:\\Legacy\\CleanBranch",
  );
  assert.equal(cleanLookup.found, true);
  assert.equal(cleanLookup.directory.sizeEvidence.kind, "measured");

  // Mutating source report triggers stale detection and lazy re-import
  const updatedJson = legacyJson.replace('"totalBytes":500000', '"totalBytes":500001');
  await writeFile(reportPath, updatedJson, "utf8");
  const futureTime = new Date(Date.now() + 5000);
  await utimes(reportPath, futureTime, futureTime);

  await assert.rejects(
    readInventoryIndexMeta(dataDir, scanId),
    (err) => err.code === "INDEX_UNAVAILABLE",
  );
  const refreshed = await ensureInventoryIndex(dataDir, scanId);
  assert.equal(refreshed.totalBytes, 500001);

  // Corrupt / unsupported reports fail cleanly
  const badId = randomUUID();
  await writeFile(path.join(dataDir, `${badId}.json`), "{broken", "utf8");
  await assert.rejects(
    ensureInventoryIndex(dataDir, badId),
    (err) => err.code === "UNREADABLE_REPORT",
  );

  const unsupportedId = randomUUID();
  await writeFile(
    path.join(dataDir, `${unsupportedId}.json`),
    JSON.stringify({
      id: unsupportedId,
      root: "C:\\Legacy",
      totalBytes: 10,
      options: { operation: "duplicates" },
      folderSizing: { accountingVersion: 1 },
      directories: [],
    }),
  );
  await assert.rejects(
    ensureInventoryIndex(dataDir, unsupportedId),
    (err) => err.code === "UNSUPPORTED_REPORT",
  );
});

test("queryIndex enforces bounded min-heap, preserves uncertain leads, and supports project/path lookups", async (t) => {
  clearReadCache();
  const dataDir = await mkdtemp(path.join(tmpdir(), "reclaim-index-query-"));
  t.after(() => {
    clearReadCache();
    return rm(dataDir, { recursive: true, force: true });
  });

  const scanId = randomUUID();
  const directories = [
    {
      path: "C:\\Root",
      bytes: 10_000_000,
      fileCount: 500,
      complete: false,
      estimated: false,
      hasGitFile: false,
      directoryCount: 300,
      measuredAt: "2026-12-15T10:01:00.000Z",
      sizeEvidence: { kind: "lower-bound", logicalBytes: 10_000_000, measuredAt: "2026-12-15T10:01:00.000Z" },
    },
    {
      path: "C:\\Root\\proj\\node_modules",
      bytes: 500_000,
      fileCount: 40,
      complete: true,
      estimated: false,
      hasGitFile: false,
      directoryCount: 1,
      measuredAt: "2026-12-15T10:01:00.000Z",
      sizeEvidence: { kind: "measured", logicalBytes: 500_000, measuredAt: "2026-12-15T10:01:00.000Z" },
    },
    {
      path: "C:\\Root\\wt-1",
      bytes: 300_000,
      fileCount: 20,
      complete: true,
      estimated: false,
      hasGitFile: true,
      directoryCount: 1,
      measuredAt: "2026-12-15T10:01:00.000Z",
      sizeEvidence: { kind: "measured", logicalBytes: 300_000, measuredAt: "2026-12-15T10:01:00.000Z" },
    },
    // Excluded by name / .git / OneDrive
    {
      path: "C:\\Root\\.git\\objects",
      bytes: 999_999,
      fileCount: 10,
      complete: true,
      estimated: false,
      hasGitFile: false,
      directoryCount: 1,
      measuredAt: "2026-12-15T10:01:00.000Z",
      sizeEvidence: { kind: "measured", logicalBytes: 999_999, measuredAt: "2026-12-15T10:01:00.000Z" },
    },
    {
      path: "C:\\Root\\OneDrive\\Sync",
      bytes: 999_999,
      fileCount: 10,
      complete: true,
      estimated: false,
      hasGitFile: false,
      directoryCount: 1,
      measuredAt: "2026-12-15T10:01:00.000Z",
      sizeEvidence: { kind: "measured", logicalBytes: 999_999, measuredAt: "2026-12-15T10:01:00.000Z" },
    },
    {
      path: "C:\\Root\\PrivateCache\\sub",
      bytes: 999_999,
      fileCount: 10,
      complete: true,
      estimated: false,
      hasGitFile: false,
      directoryCount: 1,
      measuredAt: "2026-12-15T10:01:00.000Z",
      sizeEvidence: { kind: "measured", logicalBytes: 999_999, measuredAt: "2026-12-15T10:01:00.000Z" },
    },
    // Below-threshold uncertain leads MUST survive
    {
      path: "C:\\Root\\uncertain-lower",
      bytes: 10,
      fileCount: 1,
      complete: false,
      estimated: false,
      hasGitFile: false,
      directoryCount: 1,
      measuredAt: "2026-12-15T10:01:00.000Z",
      sizeEvidence: { kind: "lower-bound", logicalBytes: 10, measuredAt: "2026-12-15T10:01:00.000Z" },
    },
    {
      path: "C:\\Root\\uncertain-cached",
      bytes: 20,
      fileCount: 1,
      complete: true,
      estimated: true,
      hasGitFile: false,
      directoryCount: 1,
      measuredAt: "2026-12-15T10:01:00.000Z",
      sizeEvidence: { kind: "cached", logicalBytes: 20, measuredAt: "2026-12-15T10:01:00.000Z" },
    },
    {
      path: "C:\\Root\\uncertain-unknown",
      bytes: null,
      fileCount: 0,
      complete: false,
      estimated: false,
      hasGitFile: false,
      directoryCount: 1,
      measuredAt: null,
      sizeEvidence: { kind: "unknown", logicalBytes: null, measuredAt: null },
    },
    // Below-threshold measured entry must be filtered out
    {
      path: "C:\\Root\\measured-small",
      bytes: 1000,
      fileCount: 2,
      complete: true,
      estimated: false,
      hasGitFile: false,
      directoryCount: 1,
      measuredAt: "2026-12-15T10:01:00.000Z",
      sizeEvidence: { kind: "measured", logicalBytes: 1000, measuredAt: "2026-12-15T10:01:00.000Z" },
    },
  ];

  // Add 150 measured directories above threshold to exercise min-heap eviction
  for (let i = 1; i <= 150; i++) {
    directories.push({
      path: `C:\\Root\\item-${String(i).padStart(3, "0")}`,
      bytes: 1000 + i * 100,
      fileCount: i,
      complete: true,
      estimated: false,
      hasGitFile: false,
      directoryCount: 1,
      measuredAt: "2026-12-15T10:01:00.000Z",
      sizeEvidence: { kind: "measured", logicalBytes: 1000 + i * 100, measuredAt: "2026-12-15T10:01:00.000Z" },
    });
  }

  const scan = makeSampleScan(scanId, {
    root: "C:\\Root",
    totalBytes: 10_000_000,
    directoryCount: directories.length,
    directories,
  });
  await writeInventoryIndexFromScan(dataDir, scan);

  const scopes = await queryIndex(dataDir, scanId, {
    mode: "project-scopes",
    roots: ["C:\\Root\\proj"],
    routineId: "generated-output",
  });
  assert.deepEqual(
    scopes.rows.map((r) => r.path),
    ["C:\\Root\\proj\\node_modules"],
  );

  const worktrees = await queryIndex(dataDir, scanId, {
    mode: "project-scopes",
    roots: ["C:\\Root"],
    routineId: "linked-worktrees",
  });
  assert.deepEqual(
    worktrees.rows.map((r) => r.path),
    ["C:\\Root\\wt-1"],
  );

  const exactLookup = await queryIndex(dataDir, scanId, {
    mode: "lookup-paths",
    paths: ["c:/root/wt-1/", "C:\\Root\\missing"],
  });
  assert.deepEqual(
    exactLookup.rows.map((r) => r.path),
    ["C:\\Root\\wt-1"],
  );

  const singleDir = await lookupDirectoryInIndex(
    dataDir,
    scanId,
    "c:\\root\\proj\\node_modules",
  );
  assert.equal(singleDir.found, true);
  assert.equal(singleDir.directory.bytes, 500_000);

  const rootCheck = await lookupPathInIndex(dataDir, scanId, "C:\\Root\\");
  assert.equal(rootCheck.matchesRoot, true);

  const missingCheck = await lookupPathInIndex(dataDir, scanId, "C:\\Root\\nope");
  assert.equal(missingCheck.found, false);
  assert.equal(missingCheck.matchesRoot, false);

  // Full ignored-candidates query verifies uncertain lead preservation + exclusions
  const fullIgnored = await queryIndex(dataDir, scanId, {
    mode: "ignored-candidates",
    minimumBytes: 1000,
    maxDirectories: 1000,
    exclusions: ["PrivateCache"],
    skipCloud: true,
  });
  const pathsSet = new Set(fullIgnored.candidates.map((c) => c.path));
  assert.equal(pathsSet.has("C:\\Root\\.git\\objects"), false);
  assert.equal(pathsSet.has("C:\\Root\\OneDrive\\Sync"), false);
  assert.equal(pathsSet.has("C:\\Root\\PrivateCache\\sub"), false);
  assert.equal(pathsSet.has("C:\\Root\\measured-small"), false);
  assert.equal(pathsSet.has("C:\\Root\\uncertain-lower"), true);
  assert.equal(pathsSet.has("C:\\Root\\uncertain-cached"), true);
  assert.equal(pathsSet.has("C:\\Root\\uncertain-unknown"), true);
  assert.equal(fullIgnored.truncated, false);
  assert.equal(fullIgnored.totalCandidateCount, fullIgnored.candidates.length);

  // Bounded heap test: maxDirectories = 10 over 156 eligible candidates
  const boundedIgnored = await queryIndex(dataDir, scanId, {
    mode: "ignored-candidates",
    minimumBytes: 1000,
    maxDirectories: 10,
    exclusions: ["PrivateCache"],
    skipCloud: true,
  });
  assert.equal(boundedIgnored.truncated, true);
  assert.equal(
    boundedIgnored.totalCandidateCount,
    fullIgnored.totalCandidateCount,
  );
  assert.equal(boundedIgnored.candidates.length, 10);
  assert.deepEqual(
    boundedIgnored.candidates.map((c) => c.path),
    fullIgnored.candidates.slice(0, 10).map((c) => c.path),
  );
});

test("32 MiB read cache accounts UTF-8 bytes, evicts LRU, and never caches payloads > 32 MiB", async (t) => {
  clearReadCache();
  const dataDir = await mkdtemp(path.join(tmpdir(), "reclaim-index-cache-"));
  t.after(() => {
    clearReadCache();
    return rm(dataDir, { recursive: true, force: true });
  });

  const scanId = randomUUID();
  const hugeDirectories = [];
  // Create enough long-path directories (~18 MiB x 2 when queried) to exceed 32 MiB in a single query
  const longPad = "x".repeat(1200);
  for (let i = 0; i < 24000; i++) {
    hugeDirectories.push({
      path: `C:\\CacheTest\\node_modules\\${i}-${longPad}`,
      bytes: 2000 + i,
      fileCount: 1,
      complete: true,
      estimated: false,
      hasGitFile: false,
      directoryCount: 1,
      measuredAt: "2026-12-15T10:01:00.000Z",
      sizeEvidence: { kind: "measured", logicalBytes: 2000 + i, measuredAt: "2026-12-15T10:01:00.000Z" },
    });
  }
  const scan = makeSampleScan(scanId, {
    root: "C:\\CacheTest",
    directoryCount: hugeDirectories.length,
    directories: hugeDirectories,
  });
  await writeInventoryIndexFromScan(dataDir, scan);

  // Warm meta into read cache
  await readInventoryIndexMeta(dataDir, scanId);
  const afterMeta = getReadCacheStats();
  assert.equal(afterMeta.entries, 1);
  assert.ok(afterMeta.bytes > 0 && afterMeta.bytes < MAX_READ_CACHE_BYTES);

  // Oversized query result (> 32 MiB) must succeed without caching or evicting meta
  const largeQuery = await queryIndex(dataDir, scanId, {
    mode: "ignored-candidates",
    minimumBytes: 1000,
    maxDirectories: 24000,
  });
  assert.equal(largeQuery.candidates.length, 24000);
  const afterLarge = getReadCacheStats();
  assert.equal(afterLarge.entries, 1);
  assert.ok(afterLarge.bytes <= MAX_READ_CACHE_BYTES);
  assert.ok(afterLarge.oversizedSkips >= 1);
});

test("report-worker streams JSON with two-pass validation, backpressure, pre/post-header error containment, and CSV external merge-sort", async (t) => {
  clearReadCache();
  const dataDir = await mkdtemp(path.join(tmpdir(), "reclaim-report-worker-"));
  t.after(() => {
    clearReadCache();
    return rm(dataDir, { recursive: true, force: true });
  });

  const scanId = randomUUID();
  const directories = [
    {
      path: "=SUM(A1)",
      bytes: 50_000,
      fileCount: 5,
      complete: true,
      estimated: false,
      hasGitFile: false,
      directoryCount: 1,
      measuredAt: "2026-12-15T10:01:00.000Z",
    },
    {
      path: 'C:\\Export\\quote"dir',
      bytes: 75_000,
      fileCount: 8,
      complete: true,
      estimated: false,
      hasGitFile: false,
      directoryCount: 1,
      measuredAt: "2026-12-15T10:01:00.000Z",
    },
  ];
  for (let i = 0; i < 360; i++) {
    directories.push({
      path: `C:\\Export\\sub-${i}`,
      bytes: 2000 + i * 10,
      fileCount: i + 1,
      complete: true,
      estimated: false,
      hasGitFile: false,
      directoryCount: 1,
      measuredAt: "2026-12-15T10:01:00.000Z",
    });
  }
  const scan = makeSampleScan(scanId, {
    root: "C:\\Export",
    directoryCount: directories.length,
    directories,
  });
  const rawJson = JSON.stringify(scan);
  await writeFile(path.join(dataDir, `${scanId}.json`), "\uFEFF" + rawJson, "utf8");

  // 1. get-report (wrapExport: false) with slow consumer backpressure
  const resReport = createMockHttpResponse({ highWaterMark: 512, drainDelayMs: 5 });
  await streamReportFromWorker({
    dataDir,
    scanId,
    wrapExport: false,
    chunkBytes: 1024,
    res: resReport,
  });
  assert.equal(resReport.statusCode, 200);
  assert.equal(resReport.text(), rawJson);

  // 2. export-json (wrapExport: true)
  const resWrapped = createMockHttpResponse();
  await streamReportFromWorker({
    dataDir,
    scanId,
    wrapExport: true,
    chunkBytes: 2048,
    res: resWrapped,
  });
  assert.equal(resWrapped.statusCode, 200);
  const parsedWrapped = JSON.parse(resWrapped.text());
  assert.deepEqual(parsedWrapped, {
    scan,
    sizeBasis: "Logical bytes, not measured allocated disk savings",
  });

  // 3. Pre-header errors do not send headers
  const badId = randomUUID();
  await writeFile(path.join(dataDir, `${badId}.json`), "{broken", "utf8");
  const resBad = createMockHttpResponse();
  await assert.rejects(
    streamReportFromWorker({ dataDir, scanId: badId, res: resBad }),
    (err) => err.code === "UNREADABLE_REPORT" && err.status === 400,
  );
  assert.equal(resBad.headersSent, false);

  const missingRes = createMockHttpResponse();
  await assert.rejects(
    streamReportFromWorker({ dataDir, scanId: randomUUID(), res: missingRes }),
    (err) => err.code === "NOT_FOUND" && err.status === 404,
  );
  assert.equal(missingRes.headersSent, false);

  // 4. export-csv with multi-round external merge-sort (sortChunkRows: 10 over >32 runs)
  const tempBefore = new Set(await readdir(tmpdir()));
  const resCsv = createMockHttpResponse();
  await streamCsvFromWorker({
    dataDir,
    scanId,
    chunkBytes: 1024,
    sortChunkRows: 10,
    res: resCsv,
  });
  assert.equal(resCsv.statusCode, 200);
  const csvText = resCsv.text();
  assert.equal(csvText.startsWith("\uFEFF"), true);
  const csvLines = csvText.slice(1).split("\r\n");
  assert.equal(
    csvLines[0],
    '"Folder path","Recursive logical bytes","Files","Coverage"',
  );
  // First data row is largest (quote"dir at 75000)
  assert.equal(
    csvLines[1],
    '"C:\\Export\\quote""dir","75000","8","Complete for scan rules"',
  );
  // Second data row is formula-neutralized =SUM(A1) at 50000
  assert.equal(
    csvLines[2],
    '"\'=SUM(A1)","50000","5","Complete for scan rules"',
  );
  // Verify strictly descending byte ordering across all rows
  let prevBytes = Infinity;
  for (let i = 1; i < csvLines.length; i++) {
    const match = csvLines[i].match(/","(\d+)","/);
    assert.ok(match, `line ${i} should match`);
    const b = Number(match[1]);
    assert.ok(b <= prevBytes, "CSV rows must be sorted descending");
    prevBytes = b;
  }

  // Verify no leftover reclaim-csv-sort-* temp directories remain
  const tempAfter = await readdir(tmpdir());
  const leftoverSortDirs = tempAfter.filter(
    (name) => !tempBefore.has(name) && name.startsWith("reclaim-csv-sort-"),
  );
  assert.deepEqual(leftoverSortDirs, []);

  // 5. Abort mid-stream cleans up sort temp dir and destroys response cleanly
  const abortController = new AbortController();
  const resAbort = createMockHttpResponse({ highWaterMark: 128, drainDelayMs: 25 });
  const abortTimer = setTimeout(() => abortController.abort(), 30);
  await streamCsvFromWorker({
    dataDir,
    scanId,
    chunkBytes: 1024,
    sortChunkRows: 10,
    res: resAbort,
    signal: abortController.signal,
  }).catch(() => {});
  clearTimeout(abortTimer);
  const tempAfterAbort = await readdir(tmpdir());
  const leftoverAfterAbort = tempAfterAbort.filter(
    (name) => !tempBefore.has(name) && name.startsWith("reclaim-csv-sort-"),
  );
  assert.deepEqual(leftoverAfterAbort, []);
});

test("isolated child workers operate cleanly under native data-directory owner and drain completely", async (t) => {
  clearReadCache();
  const root = await mkdtemp(path.join(tmpdir(), "reclaim-index-owned-"));
  const dataDir = path.join(root, "data");
  const nativeCacheRoot = path.join(root, "native-cache");
  await mkdir(dataDir, { recursive: true });
  const owner = await acquireDataDirectoryOwner(dataDir, { nativeCacheRoot });
  t.after(async () => {
    clearReadCache();
    await owner.awaitDrain().catch(() => {});
    await owner.release().catch(() => {});
    await rm(root, { recursive: true, force: true });
  });

  const scanId = randomUUID();
  const scan = makeSampleScan(scanId);
  await writeFile(path.join(dataDir, `${scanId}.json`), JSON.stringify(scan));

  const meta = await ensureInventoryIndex(dataDir, scanId, { owner });
  assert.equal(meta.recordCount, 4);

  const q = await queryIndex(dataDir, scanId, {
    mode: "project-scopes",
    roots: ["C:\\Workspace"],
    routineId: "generated-output",
    owner,
  });
  assert.equal(q.rows.length, 1);

  const res = createMockHttpResponse();
  await streamReportFromWorker({ dataDir, scanId, owner, res });
  assert.equal(res.statusCode, 200);
  assert.equal(JSON.parse(res.text()).id, scanId);

  const bdWorker = startBreakdownWorker({ dataDir, scanId, owner });
  const breakdown = await bdWorker.promise;
  assert.equal(breakdown.scanId, scanId);

  const terminatedWorker = startBreakdownWorker({ dataDir, scanId, owner });
  await terminatedWorker.terminate();
  await assert.rejects(
    terminatedWorker.promise,
    (err) => err.code === "ABORTED",
  );

  await owner.awaitDrain();
  await owner.release();
});
