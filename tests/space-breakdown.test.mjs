import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtemp,
  mkdir,
  writeFile,
  readFile,
  readdir,
  rm,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  SPACE_BREAKDOWN_MAX_BYTES,
  SPACE_BREAKDOWN_TOP_LIMIT,
  selectTopNonOverlappingDirectories,
  serializeSpaceBreakdown,
} from "../shared/space-breakdown.ts";
import { lookupVolume } from "../server/volume.mjs";
import {
  buildSpaceBreakdown,
  readSpaceBreakdown,
  writeSpaceBreakdown,
} from "../server/space-breakdown.mjs";
import {
  generateSpaceBreakdownFromFile,
  startBreakdownWorker,
} from "../server/breakdown-worker.mjs";
import { writeScanBreakdown } from "../server/scan-worker.mjs";
import { inventory, applyPurge } from "../scripts/purge-scan-results.mjs";

const quietProcesses = {
  observe: async () => ({ candidates: [], ambiguous: [] }),
  validateEvidence: async () => true,
};

test("top-15 selection excludes root, deduplicates case-insensitively, ignores folderMinBytes, and never pairs ancestors with descendants", () => {
  const root = "C:\\";
  const dirs = [
    { path: "C:\\", bytes: 900_000_000, fileCount: 100, complete: true },
    { path: "c:/", bytes: 900_000_000, fileCount: 100, complete: true },
    { path: "D:\\Outside", bytes: 800_000_000, fileCount: 50, complete: true },
    { path: "C:\\Win", bytes: 500, fileCount: 1, complete: true },
    { path: "C:\\Windows", bytes: 300_000_000, fileCount: 20, complete: false },
    { path: "c:\\windows\\", bytes: 300_000_000, fileCount: 20, complete: true },
    { path: "C:\\Windows\\System32", bytes: 250_000_000, fileCount: 10, complete: true },
    { path: "C:\\Alpha", bytes: 100_000_000, fileCount: 5, complete: true },
    { path: "C:\\Alpha\\Nested", bytes: 100_000_000, fileCount: 5, complete: true },
    { path: "C:\\InvalidZero", bytes: 0, fileCount: 0, complete: true },
    { path: "C:\\InvalidFloat", bytes: 12.5, fileCount: 1, complete: true },
    // Small folder well below 500 MB folderMinBytes must remain eligible
    { path: "C:\\TinyWorkspace", bytes: 1_024, fileCount: 2, complete: true },
  ];
  for (let i = 1; i <= 16; i++) {
    dirs.push({
      path: `C:\\Bucket${String(i).padStart(2, "0")}`,
      bytes: 10_000_000 - i * 1000,
      fileCount: i,
      complete: true,
    });
  }

  const selected = selectTopNonOverlappingDirectories(dirs, root, {
    fallbackMeasuredAt: "2026-12-11T00:00:00.000Z",
    caseInsensitive: true,
  });

  assert.equal(selected.length, SPACE_BREAKDOWN_TOP_LIMIT);
  assert.equal(selected.some((d) => d.path.toLowerCase() === "c:\\"), false);
  assert.equal(selected.some((d) => d.path.startsWith("D:\\")), false);
  // Deduplication kept complete: true copy of C:\Windows
  assert.equal(selected[0].path, "c:\\windows\\");
  assert.equal(selected[0].complete, true);
  // Ancestor C:\Alpha beats descendant C:\Alpha\Nested on equal bytes
  assert.equal(selected.some((d) => d.path === "C:\\Alpha"), true);
  assert.equal(selected.some((d) => d.path === "C:\\Alpha\\Nested"), false);
  assert.equal(selected.some((d) => d.path === "C:\\Windows\\System32"), false);
  // Prefix sibling C:\Win is NOT treated as an ancestor of C:\Windows
  assert.equal(
    selected.every((a, idx) =>
      selected.every(
        (b, j) =>
          idx === j ||
          (!a.path.toLowerCase().startsWith(b.path.toLowerCase() + "\\") &&
            !b.path.toLowerCase().startsWith(a.path.toLowerCase() + "\\")),
      ),
    ),
    true,
  );
});

test("buildSpaceBreakdown handles live volume gap, incomplete/estimated qualifiers, hardlink excess, subfolder, and historical backfill", async () => {
  const baseScan = {
    id: randomUUID(),
    root: "C:\\",
    status: "completed",
    startedAt: "2026-12-15T10:00:00.000Z",
    completedAt: "2026-12-15T10:05:00.000Z",
    totalBytes: 400_000,
    fileCount: 40,
    directoryCount: 5,
    notices: ["Logical totals note"],
    options: { operation: "folder-sizes", folderMinBytes: 500_000_000 },
    folderSizing: { accountingVersion: 2, scopeComplete: true, estimated: false },
    directories: [
      { path: "C:\\", bytes: 400_000, fileCount: 40, complete: true },
      { path: "C:\\Users", bytes: 250_000, fileCount: 25, complete: true },
      { path: "C:\\Windows", bytes: 100_000, fileCount: 10, complete: true },
    ],
  };

  // 1. Completed live drive-root scan
  const live = await buildSpaceBreakdown(baseScan, {
    mode: "live",
    volumeLookup: async () => ({ Size: 1_000_000, SizeRemaining: 300_000 }),
  });
  assert.equal(live.scopeKind, "drive-root");
  assert.equal(live.volume.available, true);
  assert.equal(live.volume.source, "get-volume");
  assert.equal(live.volume.usedBytes, 700_000);
  assert.equal(live.volume.measuredAt, baseScan.completedAt);
  assert.equal(live.topSumBytes, 350_000);
  assert.equal(live.otherCountedBytes, 50_000);
  assert.equal(live.gap.available, true);
  assert.equal(live.gap.unaccountedBytes, 300_000);
  assert.equal(live.gap.signedDifferenceBytes, 300_000);
  assert.equal(live.gap.logicalExceedsVolumeUsed, false);
  assert.match(live.gap.reason, /Difference between volume used bytes/);

  // 2. Partial + estimated scan qualifies gap reason explicitly
  const partialEstimated = await buildSpaceBreakdown(
    {
      ...baseScan,
      status: "partial",
      folderSizing: {
        accountingVersion: 2,
        scopeComplete: false,
        estimated: true,
      },
    },
    {
      mode: "live",
      volumeLookup: async () => ({ Size: 1_000_000, SizeRemaining: 300_000 }),
    },
  );
  assert.equal(partialEstimated.gap.available, true);
  assert.match(partialEstimated.gap.reason, /partial/i);
  assert.match(partialEstimated.gap.reason, /cached branch estimates/i);
  assert.match(partialEstimated.gap.reason, /unvisited folders/i);

  // 3. Hardlink/sparse logical excess over volume used bytes does not clamp signedDifferenceBytes
  const excess = await buildSpaceBreakdown(
    { ...baseScan, totalBytes: 900_000 },
    {
      mode: "live",
      volumeLookup: async () => ({ Size: 1_000_000, SizeRemaining: 300_000 }),
    },
  );
  assert.equal(excess.gap.available, true);
  assert.equal(excess.gap.logicalExceedsVolumeUsed, true);
  assert.equal(excess.gap.signedDifferenceBytes, -200_000);
  assert.equal(excess.gap.unaccountedBytes, 0);
  assert.match(excess.gap.reason, /hardlinks or sparse/i);
  assert.equal(excess.otherCountedBytes, 550_000);

  // 3b. topSumBytes > totalBytes sets otherCountedBytes to null and appends notice
  const invalidTopSum = await buildSpaceBreakdown(
    { ...baseScan, totalBytes: 200_000 },
    {
      mode: "live",
      volumeLookup: async () => ({ Size: 1_000_000, SizeRemaining: 300_000 }),
    },
  );
  assert.equal(invalidTopSum.otherCountedBytes, null);
  assert.equal(
    invalidTopSum.notices.some((n) => /exceed scan total bytes/i.test(n)),
    true,
  );

  // 4. Subfolder root omits gap with explicit disclosure
  const subfolder = await buildSpaceBreakdown(
    {
      ...baseScan,
      root: path.resolve("subfolder-test"),
      directories: [
        {
          path: path.join(path.resolve("subfolder-test"), "src"),
          bytes: 120_000,
          fileCount: 5,
          complete: true,
        },
      ],
    },
    { mode: "live" },
  );
  assert.equal(subfolder.scopeKind, "subfolder");
  assert.equal(subfolder.gap.available, false);
  assert.match(subfolder.gap.reason, /subfolder/i);

  // 5. Historical backfill uses saved scan.disk and never substitutes live Get-Volume
  const backfillWithDisk = await buildSpaceBreakdown(
    { ...baseScan, disk: { total: 2_000_000, free: 1_200_000 } },
    { mode: "backfill" },
  );
  assert.equal(backfillWithDisk.volume.available, true);
  assert.equal(backfillWithDisk.volume.source, "saved-scan-disk");
  assert.equal(backfillWithDisk.volume.usedBytes, 800_000);
  assert.equal(backfillWithDisk.volume.measuredAt, baseScan.completedAt);
  assert.equal(backfillWithDisk.gap.available, true);
  assert.equal(backfillWithDisk.gap.unaccountedBytes, 400_000);

  const backfillNoDisk = await buildSpaceBreakdown(baseScan, {
    mode: "backfill",
  });
  assert.equal(backfillNoDisk.volume.available, false);
  assert.match(backfillNoDisk.volume.reason, /saved scan has no volume usage/i);
  assert.equal(backfillNoDisk.gap.available, false);
  assert.equal(backfillNoDisk.gap.reason, backfillNoDisk.volume.reason);
});

test("lookupVolume validates drive letters and executes real Get-Volume on Windows", async () => {
  const invalid = await lookupVolume("\\\\server\\share\\folder");
  assert.equal(invalid.available, false);

  const rejectedMetrics = await lookupVolume("C:\\", {
    volumeLookup: async () => ({ Size: 100, SizeRemaining: 200 }),
  });
  assert.equal(rejectedMetrics.available, false);

  if (process.platform === "win32") {
    const driveRoot = path.parse(path.resolve(".")).root;
    const real = await lookupVolume(driveRoot);
    assert.equal(real.available, true);
    assert.equal(real.source, "get-volume");
    assert.ok(real.totalBytes > 0);
    assert.equal(real.usedBytes, real.totalBytes - real.freeBytes);
  }
});

test("50 KB budget enforcement truncates pathological inputs and readSpaceBreakdown validates sidecars", async (t) => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "reclaim-breakdown-budget-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));

  const scanId = randomUUID();
  const root = "C:\\";
  const directories = [];
  for (let i = 1; i <= 15; i++) {
    directories.push({
      path: `C:\\${"very-long-segment-".repeat(250)}dir-${i}`,
      bytes: 1_000_000 - i * 100,
      fileCount: 10,
      complete: true,
    });
  }
  const scan = {
    id: scanId,
    root,
    status: "completed",
    startedAt: "2026-12-15T10:00:00.000Z",
    completedAt: "2026-12-15T10:01:00.000Z",
    totalBytes: 20_000_000,
    fileCount: 200,
    directoryCount: 16,
    notices: Array.from({ length: 20 }, (_, i) => `Notice ${i}: ${"x".repeat(500)}`),
    options: { operation: "folder-sizes" },
    folderSizing: { accountingVersion: 2, scopeComplete: true, estimated: false },
    directories,
  };

  const breakdown = await buildSpaceBreakdown(scan, { mode: "backfill" });
  const serialized = serializeSpaceBreakdown(breakdown);
  assert.ok(Buffer.byteLength(serialized, "utf8") < SPACE_BREAKDOWN_MAX_BYTES);
  assert.equal(breakdown.truncated, true);
  assert.ok(breakdown.notices.length <= 2);
  assert.equal(
    breakdown.topSumBytes + breakdown.otherCountedBytes,
    breakdown.totalBytes,
  );

  await writeSpaceBreakdown(dataDir, breakdown);
  const files = await readdir(dataDir);
  assert.deepEqual(files, [`${scanId}.breakdown.json`]);

  const loaded = await readSpaceBreakdown(dataDir, scanId);
  assert.equal(loaded.ok, true);
  assert.equal(loaded.breakdown.scanId, scanId);

  const missing = await readSpaceBreakdown(dataDir, randomUUID());
  assert.equal(missing.ok, false);
  assert.equal(missing.reason, "not-found");

  // Corrupt JSON
  const corruptId = randomUUID();
  await writeFile(path.join(dataDir, `${corruptId}.breakdown.json`), "{bad");
  const corrupt = await readSpaceBreakdown(dataDir, corruptId);
  assert.equal(corrupt.ok, false);
  assert.equal(corrupt.reason, "unreadable");

  // Oversized >= 51200 bytes
  const oversizedId = randomUUID();
  await writeFile(
    path.join(dataDir, `${oversizedId}.breakdown.json`),
    JSON.stringify({ ...breakdown, scanId: oversizedId, pad: "a".repeat(52000) }),
  );
  const oversized = await readSpaceBreakdown(dataDir, oversizedId);
  assert.equal(oversized.ok, false);
  assert.equal(oversized.reason, "unreadable");

  // Wrong version / mismatched scanId
  const wrongVersionId = randomUUID();
  await writeFile(
    path.join(dataDir, `${wrongVersionId}.breakdown.json`),
    JSON.stringify({ ...breakdown, version: 2, scanId: wrongVersionId }),
  );
  const wrongVersion = await readSpaceBreakdown(dataDir, wrongVersionId);
  assert.equal(wrongVersion.ok, false);
  assert.equal(wrongVersion.reason, "unreadable");
});

test("streaming breakdown-worker handles >32 MB report with tricky folder names, arbitrary key order, >500 dirs, and worker thread execution", async (t) => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "reclaim-stream-worker-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));

  const scanId = randomUUID();
  const root = "C:\\";
  const trickyA = `C:\\tricky-{braces}-},"skipped":[1,2]-"quote"`;
  const trickyB = `C:\\unicode-é-日本語\\nested}][{`;

  // Put "directories" BEFORE "root", "folderSizing", "options", "disk", etc.
  // and include > 600 non-overlapping heavy directories + huge skipped/errors arrays (>32 MB total).
  const dirEntries = [];
  // Descendant arrives BEFORE ancestor for trickyA!
  dirEntries.push({
    path: `${trickyA}\\child-folder`,
    bytes: 40_000_000_000,
    fileCount: 400,
    complete: true,
    estimated: false,
    measuredAt: "2026-12-11T10:00:00.000Z",
  });
  dirEntries.push({
    path: trickyA,
    bytes: 50_000_000_000,
    fileCount: 500,
    complete: true,
    estimated: false,
    measuredAt: "2026-12-11T10:00:00.000Z",
  });
  dirEntries.push({
    path: trickyB,
    bytes: 30_000_000_000,
    fileCount: 300,
    complete: true,
    estimated: false,
    measuredAt: "2026-12-11T10:00:00.000Z",
  });
  dirEntries.push({
    path: "C:\\",
    bytes: 500_000_000_000,
    fileCount: 10000,
    complete: false,
    estimated: false,
    measuredAt: "2026-12-11T10:00:00.000Z",
  });

  // Add 650 non-overlapping directories (with ascending sizes so top-500 eviction is exercised)
  for (let i = 1; i <= 650; i++) {
    dirEntries.push({
      path: `C:\\bulk-${String(i).padStart(4, "0")}-${"p".repeat(120)}`,
      bytes: i * 1_000_000,
      fileCount: i,
      complete: true,
      estimated: false,
    });
  }

  // Pad with thousands of small skipped/errors entries and non-top directories so file > 32 MB
  const fillerDirs = [];
  const padSuffix = "x".repeat(400);
  for (let i = 0; i < 65_000; i++) {
    fillerDirs.push(
      `{"path":"C:\\\\bulk-0001-${"p".repeat(120)}\\\\sub-${i}-${padSuffix}","bytes":100,"fileCount":1,"complete":true}`,
    );
  }
  const skippedItems = Array.from(
    { length: 15_000 },
    (_, i) =>
      `{"path":"C:\\\\skip\\\\item-${i}-${padSuffix}","reason":"excluded"}`,
  );

  const json =
    `{\n` +
    `  "skipped": [${skippedItems.join(",")}],\n` +
    `  "directories": [${dirEntries.map((d) => JSON.stringify(d)).join(",")},${fillerDirs.join(",")}],\n` +
    `  "errors": [{"path":"C:\\\\System Volume Information","reason":"Access denied"}],\n` +
    `  "id": ${JSON.stringify(scanId)},\n` +
    `  "status": "partial",\n` +
    `  "startedAt": "2026-12-11T09:00:00.000Z",\n` +
    `  "completedAt": "2026-12-11T10:00:00.000Z",\n` +
    `  "totalBytes": 500000000000,\n` +
    `  "fileCount": 10000,\n` +
    `  "directoryCount": 65654,\n` +
    `  "disk": {"total": 1000000000000, "free": 200000000000},\n` +
    `  "options": {"operation": "folder-sizes", "folderMinBytes": 500000000},\n` +
    `  "folderSizing": {"accountingVersion": 2, "scopeComplete": false, "estimated": false},\n` +
    `  "notices": ["Partial scan notice"],\n` +
    `  "root": "C:\\\\"\n` +
    `}`;

  assert.ok(Buffer.byteLength(json, "utf8") > 32 * 1024 * 1024);
  await writeFile(path.join(dataDir, `${scanId}.json`), json, "utf8");

  const worker = startBreakdownWorker({ dataDir, scanId });
  const breakdown = await worker.promise;

  assert.equal(breakdown.scanId, scanId);
  assert.equal(breakdown.topDirectories.length, SPACE_BREAKDOWN_TOP_LIMIT);
  assert.equal(breakdown.topDirectories[0].path, trickyA);
  assert.equal(breakdown.topDirectories[1].path, trickyB);
  assert.equal(
    breakdown.topDirectories.some((d) => d.path === `${trickyA}\\child-folder`),
    false,
  );
  assert.equal(
    breakdown.topDirectories.some((d) => d.path.startsWith("C:\\bulk-0650-")),
    true,
  );
  assert.equal(breakdown.volume.available, true);
  assert.equal(breakdown.volume.source, "saved-scan-disk");
  assert.equal(breakdown.volume.usedBytes, 800_000_000_000);
  assert.equal(breakdown.gap.available, true);
  assert.equal(breakdown.gap.unaccountedBytes, 300_000_000_000);
  assert.match(breakdown.gap.reason, /partial/i);

  const sidecar = await readSpaceBreakdown(dataDir, scanId);
  assert.equal(sidecar.ok, true);
  assert.deepEqual(sidecar.breakdown, breakdown);

  // Unsupported report rejects with UNSUPPORTED_REPORT
  const legacyId = randomUUID();
  await writeFile(
    path.join(dataDir, `${legacyId}.json`),
    JSON.stringify({
      id: legacyId,
      root: "C:\\",
      totalBytes: 100,
      options: { operation: "legacy" },
      folderSizing: { accountingVersion: 1 },
      directories: [],
    }),
  );
  await assert.rejects(
    startBreakdownWorker({ dataDir, scanId: legacyId }).promise,
    (err) => err.code === "UNSUPPORTED_REPORT",
  );
  await assert.rejects(
    generateSpaceBreakdownFromFile({
      dataDir,
      scanId: legacyId,
      streamThresholdBytes: 1,
    }),
    (err) => err.code === "UNSUPPORTED_REPORT",
  );

  // Missing report rejects with NOT_FOUND
  await assert.rejects(
    startBreakdownWorker({ dataDir, scanId: randomUUID() }).promise,
    (err) => err.code === "NOT_FOUND",
  );
});

test("scan-worker writeScanBreakdown writes sidecar and isolates failures into notices", async (t) => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "reclaim-scan-worker-bd-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));

  const scanResult = {
    id: randomUUID(),
    root: "C:\\",
    status: "completed",
    startedAt: "2026-12-15T10:00:00.000Z",
    completedAt: "2026-12-15T10:01:00.000Z",
    totalBytes: 100_000,
    fileCount: 10,
    directoryCount: 2,
    notices: [],
    options: { operation: "folder-sizes" },
    folderSizing: { accountingVersion: 2, scopeComplete: true, estimated: false },
    directories: [
      { path: "C:\\", bytes: 100_000, fileCount: 10, complete: true },
      { path: "C:\\Data", bytes: 80_000, fileCount: 8, complete: true },
    ],
  };

  const written = await writeScanBreakdown(scanResult, dataDir, {
    volumeLookup: async () => ({ Size: 500_000, SizeRemaining: 250_000 }),
  });
  assert.equal(written.volume.usedBytes, 250_000);
  assert.equal(scanResult.notices.length, 0);
  const readBack = await readSpaceBreakdown(dataDir, scanResult.id);
  assert.equal(readBack.ok, true);

  // Failure isolation: persistence error appends notice and does not throw
  const failed = await writeScanBreakdown(scanResult, dataDir, {
    volumeLookup: async () => ({ Size: 500_000, SizeRemaining: 250_000 }),
    persistBreakdown: async () => {
      throw new Error("disk write refused");
    },
  });
  assert.equal(failed, null);
  assert.deepEqual(scanResult.notices, [
    "Space breakdown could not be saved: disk write refused",
  ]);
});

test("purge-scan-results classifies/removes breakdown artifacts and validates/scrubs routineSummaries", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "reclaim-purge-bd-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataDir = path.join(root, "data");
  const receipt = path.join(root, "receipt.json");
  await mkdir(path.join(dataDir, "intelligence"), { recursive: true });

  const idA = randomUUID();
  const idB = randomUUID();
  const state = {
    settings: {
      exclusions: [],
      skipCloud: true,
      developmentRoots: [root],
      folderMinBytes: 500_000_000,
    },
    routines: { schemaVersion: 1, presets: {}, invalidPresets: {} },
    routineSummaries: {
      "node-modules": {
        schemaVersion: 1,
        routineId: "node-modules",
        secretMarker: "ROUTINE_SECRET",
      },
    },
    cleanups: [],
    scans: [{ id: idA, root }],
  };
  await writeFile(path.join(dataDir, "state.json"), JSON.stringify(state));
  await writeFile(path.join(dataDir, `${idA}.json`), "{}");
  await writeFile(path.join(dataDir, `${idA}.breakdown.json`), "{}");
  await writeFile(path.join(dataDir, `${idB}.breakdown.tmp`), "{}");

  const options = {
    dataDir,
    receipt,
    processAdapter: quietProcesses,
    buildCommit: "a".repeat(40),
  };

  const inv = await inventory(options);
  assert.equal(
    inv.targets.some(
      (x) => x.path === `${idA}.breakdown.json` && x.kind === "space-breakdown",
    ),
    true,
  );
  assert.equal(
    inv.targets.some(
      (x) =>
        x.path === `${idB}.breakdown.tmp` &&
        x.kind === "derived-write-temporary",
    ),
    true,
  );
  assert.equal(
    (await readFile(receipt, "utf8")).includes("ROUTINE_SECRET"),
    false,
  );

  const done = await applyPurge({ ...options, exclusiveMaintenance: true });
  assert.equal(done.status, "complete");
  const remaining = await readdir(dataDir);
  assert.equal(remaining.includes(`${idA}.breakdown.json`), false);
  assert.equal(remaining.includes(`${idB}.breakdown.tmp`), false);

  const purgedState = JSON.parse(
    await readFile(path.join(dataDir, "state.json"), "utf8"),
  );
  assert.deepEqual(purgedState.routineSummaries, {});

  // Malformed routineSummaries refuses fail-closed
  for (const bad of [null, [], "invalid", 42]) {
    const badDir = path.join(root, "bad-" + randomUUID());
    await mkdir(badDir, { recursive: true });
    await writeFile(
      path.join(badDir, "state.json"),
      JSON.stringify({ ...state, routineSummaries: bad }),
    );
    await assert.rejects(
      inventory({
        ...options,
        dataDir: badDir,
        receipt: path.join(root, "r-" + randomUUID() + ".json"),
      }),
      /malformed/i,
    );
  }
});
