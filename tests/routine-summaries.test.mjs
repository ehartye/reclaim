import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtemp,
  mkdir,
  writeFile,
  readFile,
  rm,
  stat,
} from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { createApp } from "../server/app.mjs";
import {
  ROUTINE_SUMMARIES_MAX_BYTES,
  compactRoutineSummaries,
  extractCleanupChanges,
  findRoutineSummaryInvalidation,
  toInvalidatedRoutineSummary,
  utf8ByteLength,
} from "../shared/routine-summaries.ts";
import {
  buildPersistedRoutineSummary,
  loadRoutineSummaries,
  projectRoutineSummaries,
} from "../server/routine-summaries.mjs";

async function createFixture(t, { withBreakdown = false, reportOverrides } = {}) {
  const temp = await mkdtemp(path.join(tmpdir(), "reclaim-routine-summaries-"));
  let app = null;
  let extraApp = null;
  t.after(async () => {
    await extraApp?.close().catch(() => {});
    await app?.close().catch(() => {});
    await rm(temp, { recursive: true, force: true });
  });

  const rootA = path.join(temp, "workspace-a");
  const rootB = path.join(temp, "workspace-b");
  const distA = path.join(rootA, "dist");
  const targetB = path.join(rootB, "target");
  const cacheDir = path.join(temp, "npm-cache", "_cacache");
  const dataDir = path.join(temp, "data");

  for (const dir of [distA, targetB, cacheDir, dataDir]) {
    await mkdir(dir, { recursive: true });
  }
  await writeFile(
    path.join(rootA, "package.json"),
    JSON.stringify({ scripts: { build: "vite build" } }),
  );
  await writeFile(
    path.join(rootB, "Cargo.toml"),
    '[package]\nname = "fixture"\nversion = "0.1.0"\n',
  );
  await writeFile(path.join(distA, "bundle.js"), "bundle-data");
  await writeFile(path.join(targetB, "app.bin"), "rust-artifact");
  await writeFile(path.join(cacheDir, "entry"), "cache-data");

  const scanId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const completedAt = "2026-12-10T10:00:00.000Z";
  const report = {
    id: scanId,
    root: temp,
    status: "completed",
    startedAt: "2026-12-10T09:59:00.000Z",
    completedAt,
    totalBytes: 1_500_000_000,
    fileCount: 3,
    directoryCount: 4,
    directories: [
      { path: temp, bytes: 1_500_000_000, fileCount: 3, complete: true },
      { path: rootA, bytes: 700_000_000, fileCount: 1, complete: true },
      { path: distA, bytes: 650_000_000, fileCount: 1, complete: true },
      { path: rootB, bytes: 700_000_000, fileCount: 1, complete: true },
      { path: targetB, bytes: 620_000_000, fileCount: 1, complete: true },
    ],
    options: { operation: "folder-sizes", exclusions: [], skipCloud: true },
    folderSizing: {
      accountingVersion: 2,
      minimumBytes: 0,
      scopeComplete: true,
      estimated: false,
    },
    notices: [],
    ...reportOverrides,
  };
  await writeFile(path.join(dataDir, `${scanId}.json`), JSON.stringify(report));

  if (withBreakdown) {
    const breakdown = {
      version: 1,
      scanId,
      root: temp,
      status: "completed",
      startedAt: report.startedAt,
      completedAt,
      generatedAt: completedAt,
      scopeKind: "subfolder",
      sizeBasis: "logical-file-entries",
      scopeComplete: true,
      estimated: false,
      totalBytes: report.totalBytes,
      fileCount: report.fileCount,
      directoryCount: report.directoryCount,
      topDirectories: [
        {
          path: rootA,
          name: "workspace-a",
          bytes: 700_000_000,
          fileCount: 1,
          complete: true,
          estimated: false,
          measuredAt: completedAt,
        },
      ],
      topSumBytes: 700_000_000,
      otherCountedBytes: 800_000_000,
      volume: { available: false, reason: "Subfolder scan" },
      gap: {
        available: false,
        label: "Unaccounted / System / Access-denied",
        reason: "Subfolder scan",
      },
      notices: [],
    };
    await writeFile(
      path.join(dataDir, `${scanId}.breakdown.json`),
      JSON.stringify(breakdown),
    );
  }

  const initialState = {
    settings: {
      developmentRoots: [rootA, rootB],
      exclusions: [],
    },
    scans: [
      {
        id: scanId,
        operation: "folder-sizes",
        root: temp,
        status: "completed",
        startedAt: report.startedAt,
        completedAt,
        totalBytes: report.totalBytes,
        fileCount: report.fileCount,
      },
    ],
    cleanups: [],
  };
  await writeFile(
    path.join(dataDir, "state.json"),
    JSON.stringify(initialState),
  );

  const probe = async () => ({
    scopes: [{ routineId: "npm-cache", path: cacheDir }],
    notices: ["Fixture probe notice."],
  });

  app = await createApp({ dataDir, routineProbe: probe });
  await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const statePayload = await fetch(`${base}/api/state`).then((r) => r.json());
  const post = (route, body, token = statePayload.token) =>
    fetch(`${base}/api/${route}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(token ? { "X-Reclaim-Token": token } : {}),
      },
      body: JSON.stringify(body),
    });

  return {
    temp,
    rootA,
    rootB,
    distA,
    targetB,
    cacheDir,
    dataDir,
    scanId,
    app,
    setExtraApp(next) {
      extraApp = next;
    },
    base,
    token: statePayload.token,
    post,
    probe,
  };
}

test("POST /api/routines/run persists compact read-only summary across restart and rejects prepare for persisted/stale candidates", async (t) => {
  const f = await createFixture(t);

  const runRes = await f.post("routines/run", {
    routineId: "generated-output",
    scanId: f.scanId,
  });
  assert.equal(runRes.status, 200);
  const run = await runRes.json();
  assert.equal(run.candidates.length, 2);
  assert.ok(run.id);
  assert.ok(run.candidates[0].id);

  // Failed run must NOT overwrite prior valid summary.
  const failedRes = await f.post("routines/run", {
    routineId: "generated-output",
    scanId: "99999999-9999-4999-8999-999999999999",
  });
  assert.equal(failedRes.status, 404);

  const summariesRes = await fetch(`${f.base}/api/routines/summaries`);
  assert.equal(summariesRes.status, 200);
  const { summaries } = await summariesRes.json();
  const persisted = summaries["generated-output"];
  assert.ok(persisted);
  assert.equal(persisted.invalidated, false);
  assert.equal(persisted.persisted, true);
  assert.equal(persisted.expired, true);
  assert.equal(persisted.preparationDeadline, null);
  assert.equal("runId" in persisted, false);
  assert.equal("id" in persisted, false);
  assert.equal("errors" in persisted.summary.coverage, false);
  assert.equal(persisted.candidates.length, 2);
  for (const c of persisted.candidates) {
    assert.equal("id" in c, false);
    assert.equal("newestActivityAt" in c, false);
  }

  // GET /api/routines shape stays unchanged.
  const catalog = await fetch(`${f.base}/api/routines`).then((r) => r.json());
  assert.equal(catalog.definitions.length, 14);
  assert.equal("summaries" in catalog, false);

  // Restart app and confirm persistence + expired state + prepare 409 rejection.
  await f.app.close();
  const restarted = await createApp({
    dataDir: f.dataDir,
    routineProbe: f.probe,
  });
  f.setExtraApp(restarted);
  await new Promise((resolve) =>
    restarted.server.listen(0, "127.0.0.1", resolve),
  );
  const base2 = `http://127.0.0.1:${restarted.server.address().port}`;
  const state2 = await fetch(`${base2}/api/state`).then((r) => r.json());
  const persisted2 = state2.routineSummaries["generated-output"];
  assert.ok(persisted2);
  assert.equal(persisted2.expired, true);
  assert.equal(persisted2.preparationDeadline, null);
  assert.equal(persisted2.candidates.length, 2);

  // Persisted/stale runId and candidateId must be rejected with 409.
  const prepareStale = await fetch(`${base2}/api/routines/candidates/prepare`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Reclaim-Token": state2.token,
    },
    body: JSON.stringify({
      runId: run.id,
      candidateId: run.candidates[0].id,
    }),
  });
  assert.equal(prepareStale.status, 409);
});

test("buildPersistedRoutineSummary strips unbounded errors and compactRoutineSummaries enforces < 51,200 bytes", () => {
  const manyErrors = Array.from({ length: 200 }, (_, i) => ({
    path: `C:\\very\\deep\\path\\folder-${i}`,
    reason: `Error reason ${i}: ` + "x".repeat(300),
  }));
  const manyCandidates = Array.from({ length: 30 }, (_, i) => ({
    id: `cand-${i}`,
    path: `C:\\dev\\project-${i}\\${"sub\\".repeat(20)}dist`,
    mode: "in-app",
    kind: "generated",
    cleanupSupported: true,
    label: "JavaScript build output",
    reason: "Recognized build output " + "y".repeat(300),
    restore: "Run build",
    logicalBytes: 1_000_000_000 - i,
    estimated: false,
    complete: true,
    recordedAt: "2026-12-10T10:00:00.000Z",
    newestActivityAt: 123456789,
    ageState: "off",
    guide: { qualified: false },
  }));

  const fakeRun = {
    id: "secret-run-id",
    routineId: "generated-output",
    policyVersion: 2,
    scanId: "scan-123",
    checkedAt: "2026-12-10T10:00:00.000Z",
    parameters: {
      routineId: "generated-output",
      policyVersion: 2,
      minimumBytes: 500_000_000,
      minimumAgeDays: null,
      roots: ["C:\\dev"],
    },
    candidates: manyCandidates,
    coverage: {
      complete: false,
      candidateCount: 30,
      checkedDirectories: 500,
      errors: manyErrors,
    },
    notices: Array.from({ length: 10 }, (_, i) => `Notice ${i}: ` + "n".repeat(400)),
  };

  const built = buildPersistedRoutineSummary(fakeRun);
  assert.equal(built.candidates.length, 20);
  assert.equal(built.truncatedCandidateCount, 10);
  assert.equal(built.notices.length, 5);
  assert.equal(built.summary.coverage.errorCount, 200);
  assert.equal(built.summary.coverage.errorSample.length, 5);
  assert.ok(built.summary.coverage.errorSample[0].reason.length <= 200);
  assert.equal("errors" in built.summary.coverage, false);
  assert.equal("runId" in built, false);
  assert.equal(built.candidates[0].hasGuide, true);
  assert.equal("guide" in built.candidates[0], false);
  assert.equal("id" in built.candidates[0], false);
  assert.equal(built.expired, true);
  assert.equal(built.preparationDeadline, null);

  // Construct an oversized map exceeding 51,200 bytes across multiple routines
  const hugeMap = {};
  const hugeCandidates = Array.from({ length: 20 }, (_, i) => ({
    path: `C:\\dev\\massive\\${"a".repeat(600)}\\dist-${i}`,
    mode: "in-app",
    kind: "generated",
    cleanupSupported: true,
    reason: "r".repeat(600),
    logicalBytes: 900_000_000 - i,
    estimated: false,
    complete: true,
  }));
  for (let idx = 0; idx < 6; idx++) {
    const id = [
      "generated-output",
      "engine-imports",
      "linked-worktrees",
      "npm-cache",
      "pnpm-store",
      "gradle-cache",
    ][idx];
    hugeMap[id] = {
      ...structuredClone(built),
      routineId: id,
      checkedAt: `2026-12-${String(10 + idx).padStart(2, "0")}T10:00:00.000Z`,
      parameters: { ...built.parameters, routineId: id },
      candidates: structuredClone(hugeCandidates),
      truncatedCandidateCount: 0,
    };
  }
  assert.ok(utf8ByteLength(JSON.stringify(hugeMap)) > ROUTINE_SUMMARIES_MAX_BYTES);

  const compacted = compactRoutineSummaries(hugeMap);
  const bytes = utf8ByteLength(JSON.stringify(compacted));
  assert.ok(
    bytes < ROUTINE_SUMMARIES_MAX_BYTES,
    `Expected < ${ROUTINE_SUMMARIES_MAX_BYTES}, got ${bytes}`,
  );
  // Check that truncatedCandidateCount incremented when candidates were popped
  const remaining = Object.values(compacted).filter((e) => !e.invalidated);
  assert.ok(
    remaining.some((e) => e.truncatedCandidateCount > 0) ||
      Object.keys(compacted).length < 6,
  );
});

test("POST /api/cleanup/execute automatically invalidates overlapping routine summary idempotently while leaving non-overlapping intact", async (t) => {
  const f = await createFixture(t);

  // Run generated-output (finds distA and targetB under rootA/rootB)
  const genRunRes = await f.post("routines/run", {
    routineId: "generated-output",
    scanId: f.scanId,
  });
  assert.equal(genRunRes.status, 200);
  const genRun = await genRunRes.json();
  const distCandidate = genRun.candidates.find((c) => c.path === f.distA);
  assert.ok(distCandidate);

  // Run npm-cache (non-overlapping path cacheDir)
  const npmRunRes = await f.post("routines/run", {
    routineId: "npm-cache",
  });
  assert.equal(npmRunRes.status, 200);

  // Prepare and execute cleanup on distA
  const prepareRes = await f.post("routines/candidates/prepare", {
    runId: genRun.id,
    candidateId: distCandidate.id,
  });
  assert.equal(prepareRes.status, 200);
  const preview = await prepareRes.json();

  const execRes = await f.post("cleanup/execute", {
    id: preview.id,
    confirmation: preview.phrase,
  });
  assert.equal(execRes.status, 200);
  const cleanupResult = await execRes.json();
  assert.equal(cleanupResult.status, "deleted");

  // Reload state.json from disk directly to confirm atomic persistence in same save()
  const diskState = JSON.parse(
    await readFile(path.join(f.dataDir, "state.json"), "utf8"),
  );
  const genDisk = diskState.routineSummaries["generated-output"];
  const npmDisk = diskState.routineSummaries["npm-cache"];
  assert.equal(genDisk.invalidated, true);
  assert.equal(genDisk.persisted, true);
  assert.equal(genDisk.expired, true);
  assert.equal(genDisk.preparationDeadline, null);
  assert.equal(genDisk.invalidatedByPath, f.distA);
  assert.equal("candidates" in genDisk, false);

  assert.equal(npmDisk.invalidated, false);
  assert.equal(npmDisk.candidates[0].path, f.cacheDir);

  // Idempotent invalidation check on already-invalidated entry
  const secondInv = findRoutineSummaryInvalidation(genDisk, diskState.cleanups);
  assert.equal(secondInv.invalidated, true);
  assert.equal(secondInv.invalidatedAt, genDisk.invalidatedAt);
  assert.equal(secondInv.invalidatedByPath, genDisk.invalidatedByPath);
  const sameInvalidated = toInvalidatedRoutineSummary(genDisk, secondInv);
  assert.deepEqual(sameInvalidated, genDisk);

  // Re-running generated-output replaces InvalidatedRoutineSummary with a fresh PersistedRoutineSummary
  const rerunRes = await f.post("routines/run", {
    routineId: "generated-output",
    scanId: f.scanId,
  });
  assert.equal(rerunRes.status, 200);
  const afterRerun = await fetch(`${f.base}/api/routines/summaries`).then((r) =>
    r.json(),
  );
  assert.equal(afterRerun.summaries["generated-output"].invalidated, false);
  assert.equal(afterRerun.summaries["generated-output"].candidates.length, 1);
  assert.equal(
    afterRerun.summaries["generated-output"].candidates[0].path,
    f.targetB,
  );
});

test("preset save and settings save invalidate affected summaries; GET routes perform zero mutations", async (t) => {
  const f = await createFixture(t);

  assert.equal(
    (
      await f.post("routines/run", {
        routineId: "generated-output",
        scanId: f.scanId,
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await f.post("routines/run", {
        routineId: "npm-cache",
      })
    ).status,
    200,
  );

  // Preset save clears only that routine's summary
  assert.equal(
    (
      await f.post("routines/presets", {
        routineId: "generated-output",
        minimumBytes: 1000,
        minimumAgeDays: null,
        roots: [f.rootA],
      })
    ).status,
    200,
  );
  let summariesPayload = await fetch(`${f.base}/api/routines/summaries`).then(
    (r) => r.json(),
  );
  assert.equal(summariesPayload.summaries["generated-output"], undefined);
  assert.equal(summariesPayload.summaries["npm-cache"].invalidated, false);

  // Settings save clears all routineSummaries
  assert.equal((await f.post("settings", { exclusions: [] })).status, 200);
  summariesPayload = await fetch(`${f.base}/api/routines/summaries`).then(
    (r) => r.json(),
  );
  assert.deepEqual(summariesPayload.summaries, {});

  // Re-populate one summary, then verify GET routes perform zero disk mutations
  assert.equal(
    (
      await f.post("routines/run", {
        routineId: "npm-cache",
      })
    ).status,
    200,
  );
  const statePath = path.join(f.dataDir, "state.json");
  const stateBefore = await readFile(statePath, "utf8");
  const statBefore = await stat(statePath);

  await fetch(`${f.base}/api/state`);
  await fetch(`${f.base}/api/routines/summaries`);
  await fetch(`${f.base}/api/routines`);
  await fetch(`${f.base}/api/scans/${f.scanId}/breakdown`);

  const stateAfter = await readFile(statePath, "utf8");
  const statAfter = await stat(statePath);
  assert.equal(stateAfter, stateBefore);
  assert.equal(statAfter.mtimeMs, statBefore.mtimeMs);
});

test("loadRoutineSummaries & projectRoutineSummaries validate strictly without disk probes and handle policyVersion/dynamic invalidation", () => {
  const validSummary = buildPersistedRoutineSummary({
    id: "run-1",
    routineId: "generated-output",
    policyVersion: 2,
    checkedAt: "2026-12-10T10:00:00.000Z",
    parameters: {
      routineId: "generated-output",
      policyVersion: 2,
      minimumBytes: 500_000_000,
      minimumAgeDays: null,
      roots: ["C:\\nonexistent\\root"],
    },
    candidates: [
      {
        id: "cand-1",
        path: "C:\\nonexistent\\root\\dist",
        mode: "in-app",
        kind: "generated",
        cleanupSupported: true,
        reason: "Build output",
        logicalBytes: 600_000_000,
        estimated: false,
        complete: true,
      },
    ],
    coverage: {
      complete: true,
      candidateCount: 1,
      checkedDirectories: 1,
      errors: [],
    },
    notices: [],
  });

  // Tampered expiry/deadline + malformed sibling entries
  const stored = {
    "generated-output": {
      ...validSummary,
      expired: false,
      preparationDeadline: Date.now() + 60_000,
      runId: "forged",
    },
    "npm-cache": {
      schemaVersion: 1,
      routineId: "npm-cache",
      policyVersion: 1,
      checkedAt: "2026-12-10T09:00:00.000Z",
      invalidated: true,
      invalidatedAt: "2026-12-10T11:00:00.000Z",
      invalidatedByPath: "C:\\cache",
      reason: "Cleaned",
      expired: false,
      preparationDeadline: 999999,
    },
    "unknown-routine": { ...validSummary, routineId: "unknown-routine" },
    "engine-imports": { schemaVersion: 1, routineId: "wrong-key" },
    "linked-worktrees": "not-an-object",
  };

  const loaded = loadRoutineSummaries(stored);
  assert.deepEqual(Object.keys(loaded).sort(), [
    "generated-output",
    "npm-cache",
  ]);
  assert.equal(loaded["generated-output"].expired, true);
  assert.equal(loaded["generated-output"].preparationDeadline, null);
  assert.equal("runId" in loaded["generated-output"], false);
  assert.equal(loaded["npm-cache"].invalidated, true);
  assert.equal(loaded["npm-cache"].expired, true);
  assert.equal(loaded["npm-cache"].preparationDeadline, null);

  // Dynamic invalidation + policyVersion mismatch filtering
  const cleanups = [
    {
      path: "C:\\nonexistent\\root\\dist",
      status: "partial",
      deletedFiles: 1,
      deletedBytes: 10,
      completedAt: "2026-12-10T10:05:00.000Z",
    },
  ];
  assert.equal(extractCleanupChanges(cleanups).length, 1);

  const projected = projectRoutineSummaries(loaded, cleanups, [
    { id: "generated-output", policyVersion: 2 },
    { id: "npm-cache", policyVersion: 2 }, // mismatch -> filtered out
  ]);
  assert.deepEqual(Object.keys(projected), ["generated-output"]);
  assert.equal(projected["generated-output"].invalidated, true);
  assert.equal(
    projected["generated-output"].invalidatedByPath,
    "C:\\nonexistent\\root\\dist",
  );
  // Input object must remain unmutated
  assert.equal(loaded["generated-output"].invalidated, false);
});

test("/api/scans/:id/breakdown handles missing (404), unreadable (400), valid GET without reading full report, POST generation & coalescing", async (t) => {
  const f = await createFixture(t);

  // Unknown scan -> 404
  assert.equal(
    (
      await fetch(
        `${f.base}/api/scans/00000000-0000-4000-8000-000000000000/breakdown`,
      )
    ).status,
    404,
  );

  // Existing scan without sidecar -> 404 BREAKDOWN_NOT_GENERATED
  const missingRes = await fetch(
    `${f.base}/api/scans/${f.scanId}/breakdown`,
  );
  assert.equal(missingRes.status, 404);
  assert.equal((await missingRes.json()).code, "BREAKDOWN_NOT_GENERATED");

  // GET /api/state shows hasBreakdown: false without mutating state.scans
  const stateMissing = await fetch(`${f.base}/api/state`).then((r) => r.json());
  assert.equal(stateMissing.scans[0].hasBreakdown, false);
  assert.equal("hasBreakdown" in f.app.state.scans[0], false);

  // Corrupt sidecar -> 400 BREAKDOWN_UNREADABLE
  const sidecarPath = path.join(f.dataDir, `${f.scanId}.breakdown.json`);
  await writeFile(sidecarPath, "{not-valid-json");
  const corruptRes = await fetch(
    `${f.base}/api/scans/${f.scanId}/breakdown`,
  );
  assert.equal(corruptRes.status, 400);
  assert.equal((await corruptRes.json()).code, "BREAKDOWN_UNREADABLE");

  // Wrong version sidecar -> 400 BREAKDOWN_UNREADABLE
  await writeFile(
    sidecarPath,
    JSON.stringify({
      version: 99,
      scanId: f.scanId,
      root: f.temp,
      sizeBasis: "logical-file-entries",
      scopeKind: "subfolder",
      totalBytes: 100,
      topDirectories: [],
      volume: { available: false },
      gap: { available: false },
    }),
  );
  const badVerRes = await fetch(
    `${f.base}/api/scans/${f.scanId}/breakdown`,
  );
  assert.equal(badVerRes.status, 400);
  assert.equal((await badVerRes.json()).code, "BREAKDOWN_UNREADABLE");

  // Oversized (>= 51,200 bytes) sidecar -> 400 BREAKDOWN_UNREADABLE
  await writeFile(sidecarPath, " ".repeat(51200));
  const oversizedRes = await fetch(
    `${f.base}/api/scans/${f.scanId}/breakdown`,
  );
  assert.equal(oversizedRes.status, 400);
  assert.equal((await oversizedRes.json()).code, "BREAKDOWN_UNREADABLE");

  // POST auth enforcement
  const unauthPost = await fetch(
    `${f.base}/api/scans/${f.scanId}/breakdown`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    },
  );
  assert.equal(unauthPost.status, 403);

  // Concurrent POST requests coalesce and write valid sidecar
  const [r1, r2] = await Promise.all([
    f.post(`scans/${f.scanId}/breakdown`, {}),
    f.post(`scans/${f.scanId}/breakdown`, {}),
  ]);
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  const [b1, b2] = await Promise.all([r1.json(), r2.json()]);
  assert.deepEqual(b1, b2);
  assert.equal(b1.version, 1);
  assert.equal(b1.scanId, f.scanId);
  assert.ok(b1.topDirectories.length >= 2);

  // GET /api/state now reports hasBreakdown: true without mutating state.scans
  const stateReady = await fetch(`${f.base}/api/state`).then((r) => r.json());
  assert.equal(stateReady.scans[0].hasBreakdown, true);
  assert.equal("hasBreakdown" in f.app.state.scans[0], false);

  // Remove full <scanId>.json and verify GET /api/scans/:id/breakdown still returns 200
  await rm(path.join(f.dataDir, `${f.scanId}.json`));
  const getReady = await fetch(`${f.base}/api/scans/${f.scanId}/breakdown`);
  assert.equal(getReady.status, 200);
  assert.deepEqual(await getReady.json(), b1);
});

test("POST /api/scans/:id/breakdown returns 400 for unsupported legacy reports and closeApp terminates active workers cleanly", async (t) => {
  const f = await createFixture(t);
  const legacyId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  await writeFile(
    path.join(f.dataDir, `${legacyId}.json`),
    JSON.stringify({ id: legacyId, directories: [], options: { operation: "full" } }),
  );
  f.app.state.scans.push({ id: legacyId, root: f.temp });

  const legacyRes = await f.post(`scans/${legacyId}/breakdown`, {});
  assert.equal(legacyRes.status, 400);
  const legacyPayload = await legacyRes.json();
  assert.equal(legacyPayload.code, "UNSUPPORTED_REPORT");

  // Start a breakdown worker and immediately call app.close() while in flight
  const inFlight = f.post(`scans/${f.scanId}/breakdown`, {});
  await new Promise((resolve) => setTimeout(resolve, 10));
  await f.app.close();
  const res = await inFlight;
  assert.ok(res.status === 200 || res.status === 409);
});
