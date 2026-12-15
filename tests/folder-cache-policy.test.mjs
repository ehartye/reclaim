import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtemp,
  mkdir,
  open,
  readdir,
  rm,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { scanFolderSizes } from "../server/folder-scan.mjs";
import {
  FOLDER_CACHE_MAX_AGE_MS,
  computeFolderPolicyKey,
  encodeFolderCache,
  getFolderCacheMeta,
  loadFolderCache,
  saveFolderCache,
} from "../server/folder-cache.mjs";
import { rollupFolderRows } from "../server/folder-accounting.mjs";

async function sized(file, size) {
  await mkdir(path.dirname(file), { recursive: true });
  const h = await open(file, "w");
  try {
    await h.truncate(size);
  } finally {
    await h.close();
  }
}

test("folderScanMode defaults to fresh, accepts cached/quick, and rejects invalid modes", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "reclaim-cache-mode-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await sized(path.join(root, "a", "file"), 50);

  const defaultResult = await scanFolderSizes({ root });
  assert.equal(defaultResult.options.folderScanMode, "fresh");
  assert.equal(defaultResult.lifecycle, "completed");
  assert.equal(defaultResult.coverage.status, "complete");
  assert.equal(defaultResult.freshness.kind, "fresh");
  assert.equal(defaultResult.sizeEvidence.kind, "measured");

  await assert.rejects(
    () => scanFolderSizes({ root, folderScanMode: "invalid" }),
    /fresh or cached/i,
  );
  await assert.rejects(
    () => scanFolderSizes({ root, folderScanMode: "" }),
    /fresh or cached/i,
  );
  await assert.rejects(
    () => scanFolderSizes({ root, folderScanMode: null }),
    /fresh or cached/i,
  );
});

test("audit 1,010/3,000 nested growth and nested shrinkage keep cached estimate labeled while fresh default recounts", async (t) => {
  const temp = await mkdtemp(path.join(tmpdir(), "reclaim-cache-audit-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const root = path.join(temp, "root");
  const dataDir = path.join(temp, "data");
  const small = path.join(root, "small");
  const deepFile = path.join(small, "deep", "data");
  await sized(deepFile, 10);
  await sized(path.join(root, "large", "data"), 1000);

  const options = { root, folderMinBytes: 100, exclusions: [], skipCloud: true };
  const first = await scanFolderSizes(options);
  assert.equal(first.totalBytes, 1010);
  assert.equal(first.sizeEvidence.kind, "measured");
  assert.ok(first.volumeId);
  assert.ok(first.rootDirId);
  await saveFolderCache(dataDir, options, [], first);

  // Nested growth inside deepFile without updating small's timestamps
  await sized(deepFile, 2000);

  const loadedCached = await loadFolderCache(dataDir, options, {
    cleanupChanges: [],
  });
  const cachedResult = await scanFolderSizes(
    { ...options, folderScanMode: "cached" },
    { folderCache: loadedCached },
  );
  assert.equal(cachedResult.totalBytes, 1010);
  assert.equal(cachedResult.folderSizing.estimated, true);
  assert.equal(cachedResult.lifecycle, "completed");
  assert.equal(cachedResult.coverage.status, "partial");
  assert.ok(cachedResult.coverage.omissions.limited > 0);
  assert.equal(cachedResult.freshness.kind, "mixed");
  assert.equal(cachedResult.sizeEvidence.kind, "cached");

  const quickResult = await scanFolderSizes(
    { ...options, folderScanMode: "quick" },
    { folderCache: loadedCached },
  );
  assert.equal(quickResult.totalBytes, 1010);
  assert.equal(quickResult.sizeEvidence.kind, "cached");

  // Default omitted mode is Fresh and observes actual 3,000 bytes
  const freshDefault = await scanFolderSizes(options, {
    folderCache: loadedCached,
  });
  assert.equal(freshDefault.options.folderScanMode, "fresh");
  assert.equal(freshDefault.totalBytes, 3000);
  assert.equal(freshDefault.folderSizing.estimated, false);
  assert.equal(freshDefault.sizeEvidence.kind, "measured");
  assert.equal(freshDefault.freshness.kind, "fresh");

  // Nested shrinkage case
  const shrinkRoot = path.join(temp, "shrink");
  const shrinkDeep = path.join(shrinkRoot, "small", "deep", "data");
  await sized(shrinkDeep, 90);
  await sized(path.join(shrinkRoot, "large", "data"), 1000);
  const shrinkOpts = {
    root: shrinkRoot,
    folderMinBytes: 100,
    exclusions: [],
    skipCloud: true,
  };
  const shrinkFirst = await scanFolderSizes(shrinkOpts);
  assert.equal(shrinkFirst.totalBytes, 1090);
  await saveFolderCache(dataDir, shrinkOpts, [], shrinkFirst);
  await sized(shrinkDeep, 5);
  const shrinkCached = await scanFolderSizes(
    { ...shrinkOpts, folderScanMode: "cached" },
    {
      folderCache: await loadFolderCache(dataDir, shrinkOpts, {
        cleanupChanges: [],
      }),
    },
  );
  assert.equal(shrinkCached.totalBytes, 1090);
  assert.equal(shrinkCached.sizeEvidence.kind, "cached");
  const shrinkFresh = await scanFolderSizes(shrinkOpts);
  assert.equal(shrinkFresh.totalBytes, 1005);
  assert.equal(shrinkFresh.sizeEvidence.kind, "measured");

  // Threshold lowered below cached branch size forces recount of that branch
  const loweredThreshold = await scanFolderSizes(
    { ...options, folderMinBytes: 5, folderScanMode: "cached" },
    { folderCache: loadedCached },
  );
  assert.equal(loweredThreshold.totalBytes, 3000);
  assert.equal(loweredThreshold.folderSizing.estimated, false);
  assert.equal(loweredThreshold.sizeEvidence.kind, "measured");
});

test("24-hour boundary is inclusive at 86,400,000 ms, expires at +1 ms, and preserves original measuredAt", async (t) => {
  const temp = await mkdtemp(path.join(tmpdir(), "reclaim-cache-ttl-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const root = path.join(temp, "root");
  const dataDir = path.join(temp, "data");
  const smallDeep = path.join(root, "small", "deep", "data");
  await sized(smallDeep, 10);
  await sized(path.join(root, "large", "data"), 1000);

  const options = { root, folderMinBytes: 100, exclusions: [], skipCloud: true };
  const first = await scanFolderSizes(options);
  const originalIso = "2026-11-01T10:00:00.000Z";
  const originalMs = Date.parse(originalIso);
  const backdated = {
    ...first,
    startedAt: originalIso,
    directories: first.directories.map((d) => ({ ...d, measuredAt: originalIso })),
  };
  await saveFolderCache(dataDir, options, [], backdated);

  // Grow deep file so reuse vs recount is observable
  await sized(smallDeep, 2000);

  // Exactly 24 hours -> reused and preserves original measuredAt
  const exact24h = originalMs + FOLDER_CACHE_MAX_AGE_MS;
  const loadedExact = await loadFolderCache(dataDir, options, {
    cleanupChanges: [],
    now: exact24h,
  });
  assert.ok(loadedExact.length > 0);
  const reusedScan = await scanFolderSizes(
    { ...options, folderScanMode: "cached" },
    { folderCache: loadedExact, now: exact24h },
  );
  assert.equal(reusedScan.totalBytes, 1010);
  assert.equal(reusedScan.sizeEvidence.kind, "cached");
  assert.equal(reusedScan.sizeEvidence.measuredAt, originalIso);
  assert.equal(reusedScan.freshness.measuredAt, originalIso);
  assert.notEqual(reusedScan.freshness.sourceInventoryAt, originalIso);
  const reusedSmall = reusedScan.directories.find(
    (d) => d.path === path.join(root, "small"),
  );
  assert.equal(reusedSmall.measuredAt, originalIso);
  assert.equal(reusedSmall.sizeEvidence.measuredAt, originalIso);

  // Saving cache after cached reuse preserves original measuredAt for reused & pruned children
  await saveFolderCache(dataDir, options, loadedExact, reusedScan);
  const reloadedAfterSave = await loadFolderCache(dataDir, options, {
    cleanupChanges: [],
    now: exact24h,
  });
  const savedSmall = reloadedAfterSave.find(
    (r) => r.path === path.join(root, "small"),
  );
  assert.equal(savedSmall.measuredAt, originalIso);

  // 24 hours + 1 ms -> expired, recounted freshly with explicit notice and zero errors
  const past24h = exact24h + 1;
  const loadedExpired = await loadFolderCache(dataDir, options, {
    cleanupChanges: [],
    now: past24h,
  });
  assert.equal(loadedExpired.length, 0);
  const expiredScan = await scanFolderSizes(
    { ...options, folderScanMode: "cached" },
    { folderCache: loadedExpired, now: past24h },
  );
  assert.equal(expiredScan.totalBytes, 3000);
  assert.equal(expiredScan.status, "completed");
  assert.equal(expiredScan.errors.length, 0);
  assert.equal(expiredScan.sizeEvidence.kind, "measured");
  assert(
    expiredScan.notices.some((n) => /24-hour age limit/i.test(n)),
  );
});

test("rejects legacy v1, identity-free, changed root/volume identity, malformed/future dates, policy changes, and overlapping cleanups without read errors", async (t) => {
  const temp = await mkdtemp(path.join(tmpdir(), "reclaim-cache-reject-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const root = path.join(temp, "root");
  const dataDir = path.join(temp, "data");
  const smallDeep = path.join(root, "small", "deep", "data");
  await sized(smallDeep, 10);
  await sized(path.join(root, "large", "data"), 1000);

  const options = { root, folderMinBytes: 100, exclusions: [], skipCloud: true };
  const first = await scanFolderSizes(options);
  await saveFolderCache(dataDir, options, [], first);
  await sized(smallDeep, 2000);

  const intelDir = path.join(dataDir, "intelligence");
  const cacheFile = path.join(intelDir, (await readdir(intelDir))[0]);

  // 1. Legacy v1 cache file rejected with explicit notice
  await writeFile(
    cacheFile,
    JSON.stringify({ version: 1, records: first.directories }),
  );
  const v1Load = await loadFolderCache(dataDir, options, { cleanupChanges: [] });
  assert.equal(v1Load.length, 0);
  const v1Scan = await scanFolderSizes(
    { ...options, folderScanMode: "cached" },
    { folderCache: v1Load },
  );
  assert.equal(v1Scan.totalBytes, 3000);
  assert.equal(v1Scan.status, "completed");
  assert.equal(v1Scan.errors.length, 0);
  assert(v1Scan.notices.some((n) => /legacy v1/i.test(n)));

  // 2. Identity-free array passed directly is rejected
  const identityFreeScan = await scanFolderSizes(
    { ...options, folderScanMode: "cached" },
    { folderCache: first.directories },
  );
  assert.equal(identityFreeScan.totalBytes, 3000);
  assert.equal(identityFreeScan.errors.length, 0);
  assert(identityFreeScan.notices.some((n) => /identity/i.test(n)));

  // 3. Unsupported (null) identity in cache metadata is rejected
  const nullIdentityScan = await scanFolderSizes(
    { ...options, folderScanMode: "cached" },
    {
      folderCache: {
        version: 2,
        policyKey: first.policyKey,
        volumeId: null,
        rootDirId: first.rootDirId,
        records: first.directories,
      },
    },
  );
  assert.equal(nullIdentityScan.totalBytes, 3000);
  assert(nullIdentityScan.notices.some((n) => /identity/i.test(n)));

  // 4. Changed volumeId is rejected
  const wrongVolumeScan = await scanFolderSizes(
    { ...options, folderScanMode: "cached" },
    {
      folderCache: {
        version: 2,
        policyKey: first.policyKey,
        volumeId: first.volumeId + "-other",
        rootDirId: first.rootDirId,
        records: first.directories,
      },
    },
  );
  assert.equal(wrongVolumeScan.totalBytes, 3000);
  assert(wrongVolumeScan.notices.some((n) => /identity changed/i.test(n)));

  // 5. Real root directory replacement at the same path changes rootDirId and rejects cache
  const replacementRoot = path.join(temp, "replaced");
  await sized(path.join(replacementRoot, "small", "deep", "data"), 10);
  await sized(path.join(replacementRoot, "large", "data"), 1000);
  const replaceOpts = {
    root: replacementRoot,
    folderMinBytes: 100,
    exclusions: [],
    skipCloud: true,
  };
  const beforeReplace = await scanFolderSizes(replaceOpts);
  await saveFolderCache(dataDir, replaceOpts, [], beforeReplace);
  await rm(replacementRoot, { recursive: true, force: true });
  await sized(path.join(replacementRoot, "small", "deep", "data"), 2000);
  await sized(path.join(replacementRoot, "large", "data"), 1000);
  const loadedBeforeReplace = await loadFolderCache(dataDir, replaceOpts, {
    cleanupChanges: [],
  });
  const afterReplace = await scanFolderSizes(
    { ...replaceOpts, folderScanMode: "cached" },
    { folderCache: loadedBeforeReplace },
  );
  assert.notEqual(afterReplace.rootDirId, beforeReplace.rootDirId);
  assert.equal(afterReplace.totalBytes, 3000);
  assert(afterReplace.notices.some((n) => /identity changed/i.test(n)));

  // 6. Malformed & future dates rejected
  const badDateScan = await scanFolderSizes(
    { ...options, folderScanMode: "cached" },
    {
      folderCache: {
        version: 2,
        policyKey: first.policyKey,
        volumeId: first.volumeId,
        rootDirId: first.rootDirId,
        records: first.directories.map((d) => ({
          ...d,
          measuredAt: "2026-02-30T12:00:00Z",
        })),
      },
    },
  );
  assert.equal(badDateScan.totalBytes, 3000);
  assert(badDateScan.notices.some((n) => /invalid or future/i.test(n)));

  const futureNow = Date.now();
  const futureIso = new Date(futureNow + 60_000).toISOString();
  const futureScan = await scanFolderSizes(
    { ...options, folderScanMode: "cached" },
    {
      now: futureNow,
      folderCache: {
        version: 2,
        policyKey: first.policyKey,
        volumeId: first.volumeId,
        rootDirId: first.rootDirId,
        records: first.directories.map((d) => ({ ...d, measuredAt: futureIso })),
      },
    },
  );
  assert.equal(futureScan.totalBytes, 3000);
  assert(futureScan.notices.some((n) => /invalid or future/i.test(n)));

  // 7. Policy change (exclusions / skipCloud) produces a different policyKey and rejects mismatch
  assert.notEqual(
    computeFolderPolicyKey({ root, exclusions: ["node_modules"], skipCloud: true }),
    first.policyKey,
  );
  assert.notEqual(
    computeFolderPolicyKey({ root, exclusions: [], skipCloud: false }),
    first.policyKey,
  );
  const policyMismatchScan = await scanFolderSizes(
    { ...options, exclusions: ["other"], folderScanMode: "cached" },
    {
      folderCache: {
        version: 2,
        policyKey: first.policyKey,
        volumeId: first.volumeId,
        rootDirId: first.rootDirId,
        records: first.directories,
      },
    },
  );
  assert.equal(policyMismatchScan.totalBytes, 3000);
  assert(
    policyMismatchScan.notices.some((n) => /root or exclusion settings changed/i.test(n)),
  );

  // 8. cleanupChanges seam avoids reading corrupt state.json and invalidates overlapping cleanups
  const freshNow = Date.now();
  const measuredAtIso = new Date(freshNow - 10_000).toISOString();
  await writeFile(
    cacheFile,
    encodeFolderCache(
      [],
      {
        ...first,
        directories: first.directories.map((d) => ({
          ...d,
          measuredAt: measuredAtIso,
        })),
      },
      { options },
    ),
  );
  await writeFile(path.join(dataDir, "state.json"), "{corrupt-json");
  const withCleanups = await loadFolderCache(dataDir, options, {
    cleanupChanges: [
      { path: path.join(root, "small", "deep"), changedAt: freshNow - 5_000 },
    ],
    now: freshNow,
  });
  assert.equal(
    withCleanups.some((r) => r.path === path.join(root, "small")),
    false,
  );
  const afterCleanupScan = await scanFolderSizes(
    { ...options, folderScanMode: "cached" },
    { folderCache: withCleanups, now: freshNow },
  );
  assert.equal(afterCleanupScan.totalBytes, 3000);
  assert(
    afterCleanupScan.notices.some((n) => /overlapped a recorded cleanup/i.test(n)),
  );
});

test("typed coverage and sizeEvidence separate policy exclusions, protected, unavailable, changed, and cancelled states", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "reclaim-cache-coverage-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await sized(path.join(root, "clean", "a"), 200);
  await sized(path.join(root, "branch", "keep"), 100);
  await sized(path.join(root, "branch", "excluded", "secret"), 500);
  await sized(path.join(root, "OneDrive", "cloud"), 400);

  const policyResult = await scanFolderSizes({
    root,
    exclusions: ["excluded"],
    skipCloud: true,
    folderMinBytes: 50,
  });
  assert.equal(policyResult.lifecycle, "completed");
  assert.equal(policyResult.coverage.status, "complete");
  assert.equal(policyResult.coverage.omissions.policyExcluded, 2);
  assert.equal(policyResult.coverage.omissions.unavailable, 0);
  assert.equal(policyResult.sizeEvidence.kind, "lower-bound");
  assert.equal(
    policyResult.directories.find((d) => d.path === root).sizeEvidence.kind,
    "lower-bound",
  );
  assert.equal(
    policyResult.directories.find((d) => d.path === path.join(root, "branch"))
      .sizeEvidence.kind,
    "lower-bound",
  );
  assert.equal(
    policyResult.directories.find((d) => d.path === path.join(root, "clean"))
      .sizeEvidence.kind,
    "measured",
  );

  // Rollup propagates protected & changed omissions upward while preserving clean siblings
  const rRoot = path.join(root, "rollup");
  const rParent = path.join(rRoot, "sys-parent");
  const rClean = path.join(rRoot, "sibling");
  const rows = new Map([
    [rRoot, { path: rRoot, bytes: 0, fileCount: 0, childCount: 2, complete: true }],
    [rParent, { path: rParent, bytes: 100, fileCount: 1, childCount: 1, complete: true }],
    [rClean, { path: rClean, bytes: 300, fileCount: 2, childCount: 0, complete: true }],
  ]);
  rollupFolderRows(
    rows,
    [{ path: path.join(rParent, "System Volume Information"), kind: "protected" }],
    "2026-11-01T00:00:00.000Z",
  );
  assert.equal(rows.get(rParent).sizeEvidence.kind, "lower-bound");
  assert.equal(rows.get(rRoot).sizeEvidence.kind, "lower-bound");
  assert.equal(rows.get(rClean).sizeEvidence.kind, "measured");

  // Cancellation produces cancelled lifecycle + partial coverage + limited omission
  const ac = new AbortController();
  ac.abort();
  const cancelled = await scanFolderSizes({ root }, { signal: ac.signal });
  assert.equal(cancelled.lifecycle, "cancelled");
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.coverage.status, "partial");
  assert.ok(cancelled.coverage.omissions.limited >= 1);
  assert.equal(cancelled.sizeEvidence.kind, "lower-bound");
});
