import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { createApp } from "../server/app.mjs";
import {
  createProofStore,
  discoverRoutine,
  revalidateRoutineCandidate,
} from "../server/routine-discovery.mjs";

function makeFakeProof(runId, { routineId = "generated-output", padding = "" } = {}) {
  return {
    runId,
    routineId,
    policyVersion: 2,
    scanId: null,
    checkedAt: "2026-12-15T10:00:00.000Z",
    settingsKey: "k",
    reportOptions: { exclusions: [], skipCloud: true },
    records: {
      c1: {
        identity: "1:1:1:1",
        candidate: {
          id: "c1",
          path: `C:\\dev\\${padding}`,
          mode: "in-app",
          kind: "generated",
          cleanupSupported: true,
        },
      },
    },
  };
}

test("createProofStore accounts UTF-8 JSON bytes, enforces 8 MiB and 100-run caps, and rejects oversized proofs with 507 without evicting valid ones", () => {
  let clock = 1_000_000;
  const scheduled = [];
  const cleared = new Set();
  let nextTimerId = 1;

  const store = createProofStore({
    maxBytes: 2048,
    maxRuns: 100,
    ttlMs: 300_000,
    now: () => clock,
    setTimeout: (fn, delay) => {
      const id = nextTimerId++;
      const handle = {
        id,
        fn,
        delay,
        unreffed: false,
        unref() {
          this.unreffed = true;
          return this;
        },
      };
      scheduled.push(handle);
      return handle;
    },
    clearTimeout: (handle) => {
      if (handle?.id) cleared.add(handle.id);
    },
  });

  // Multi-byte UTF-8 accounting: 'λ' is 2 bytes in UTF-8, 1 JS char.
  const firstPayload = makeFakeProof("run-utf8", {
    padding: "λ".repeat(200),
  });
  const storedFirst = store.admit({ id: "run-utf8" }, firstPayload);
  const expectedFirstBytes = Buffer.byteLength(
    JSON.stringify(storedFirst),
    "utf8",
  );
  assert.equal(store.totalBytes, expectedFirstBytes);
  assert.ok(expectedFirstBytes > JSON.stringify(storedFirst).length);
  assert.equal(scheduled[0].delay, 300_000);
  assert.equal(scheduled[0].unreffed, true);

  // Oversized single entry (> maxBytes) throws 507 and leaves existing entry intact.
  assert.throws(
    () =>
      store.admit(
        { id: "run-huge" },
        makeFakeProof("run-huge", { padding: "x".repeat(3000) }),
      ),
    (err) => err.status === 507 && err.code === "PROOF_BUDGET_EXCEEDED",
  );
  assert.equal(store.size, 1);
  assert.equal(store.has("run-utf8"), true);

  // Cumulative budget overflow throws 507 and preserves earlier dated proofs.
  assert.throws(
    () =>
      store.admit(
        { id: "run-overflow" },
        makeFakeProof("run-overflow", { padding: "y".repeat(1600) }),
      ),
    (err) => err.status === 507 && err.code === "PROOF_BUDGET_EXCEEDED",
  );
  assert.equal(store.size, 1);
  assert.equal(store.has("run-utf8"), true);

  // 100-run capacity cap evicts oldest entry.
  store.clear();
  const capStore = createProofStore({
    maxBytes: 8 * 1024 * 1024,
    maxRuns: 100,
    ttlMs: 300_000,
    now: () => clock,
    setTimeout: (fn, delay) => {
      const id = nextTimerId++;
      return { id, fn, delay, unref() {} };
    },
    clearTimeout: () => {},
  });
  for (let i = 0; i < 100; i++) {
    capStore.admit({ id: `r-${i}` }, makeFakeProof(`r-${i}`));
  }
  assert.equal(capStore.size, 100);
  capStore.admit({ id: "r-100" }, makeFakeProof("r-100"));
  assert.equal(capStore.size, 100);
  assert.equal(capStore.has("r-0"), false);
  assert.equal(capStore.has("r-1"), true);
  assert.equal(capStore.has("r-100"), true);

  store.dispose();
  assert.equal(cleared.has(scheduled[0].id), true);
});

test("idle eviction releases proof at expiresAt without a new request and reads never renew expiry", async () => {
  let clock = 500_000;
  const timers = [];
  const store = createProofStore({
    ttlMs: 300_000,
    now: () => clock,
    setTimeout: (fn, delay) => {
      const t = { fn, delay, cleared: false, unref() {} };
      timers.push(t);
      return t;
    },
    clearTimeout: (t) => {
      if (t) t.cleared = true;
    },
  });

  const run = { id: "idle-run" };
  const admitted = store.admit(run, makeFakeProof("idle-run"));
  assert.equal(admitted.expiresAt, 800_000);

  // Reading mid-way must NEVER extend expiresAt.
  clock = 650_000;
  const readMid = store.get("idle-run");
  assert.equal(readMid.expiresAt, 800_000);
  assert.equal(timers.length, 1);

  clock = 799_999;
  assert.equal(store.has("idle-run"), true);

  // Fire idle eviction timer at expiresAt without any new HTTP/read call.
  clock = 800_000;
  timers[0].fn();
  assert.equal(store.size, 0);
  assert.equal(store.totalBytes, 0);

  // Also verify real unreffed timer evicts promptly without a request.
  const realStore = createProofStore({ ttlMs: 60 });
  realStore.admit({ id: "real-1" }, makeFakeProof("real-1"));
  assert.equal(realStore.size, 1);
  assert.ok(realStore.totalBytes > 0);
  await new Promise((r) => setTimeout(r, 140));
  assert.equal(realStore.size, 0);
  assert.equal(realStore.totalBytes, 0);
  realStore.dispose();
});

test("POST /api/routines/run returns 507 PROOF_BUDGET_EXCEEDED before mutating routineSummaries and preserves earlier proofs", async (t) => {
  const temp = await mkdtemp(path.join(tmpdir(), "reclaim-proof-507-"));
  const root = path.join(temp, "workspace");
  const distDir = path.join(root, "app", "dist");
  const cacheDir = path.join(temp, "cache", "_cacache");
  const dataDir = path.join(temp, "data");
  for (const dir of [distDir, cacheDir, dataDir]) {
    await mkdir(dir, { recursive: true });
  }
  await writeFile(
    path.join(root, "app", "package.json"),
    JSON.stringify({ scripts: { build: "vite build" } }),
  );
  await writeFile(path.join(distDir, "bundle.js"), "ok");
  await writeFile(path.join(cacheDir, "entry"), "cache");

  // Create ~8,500 distinct project dist folders or use scoped rows? Better: create 18,000?
  // Wait: let's test BOTH unit-level custom proofStore with small maxBytes on discoverRoutine
  // AND HTTP-level 507 by creating enough scoped entries (> 8 MiB proof payload).
  // Wait: creating 20,000 real directories in a unit test is slow on Windows NTFS,
  // whereas guideScopes with long paths (~1,200 chars * 7,500 scopes = > 9 MiB) or
  // pointing 7,500 guideScopes at the same existing cacheDir? No, unionRoutineCandidates deduplicates identical paths!
  // We can test discoverRoutine + revalidateRoutineCandidate with a tight createProofStore({ maxBytes: 1024 }),
  // AND test HTTP 507 via createApp with a routineProbe returning 1,000 non-overlapping 9 KB paths?
  // Wait: discoverRoutine calls checkedDirectory(p) on each scope, so they must exist on disk.
  // Creating 100 directories with 4000-char paths? Windows MAX_PATH without \\?\ is 260 chars,
  // unless we test HTTP 507 by running sequential runs or checking how big 100 runs of 100KB are!
  // Let's check: 100 runs x 100KB > 8 MiB! And 100 directories is super fast on Windows!
  const manyDirs = [];
  for (let i = 0; i < 60; i++) {
    const proj = path.join(root, `p-${String(i).padStart(3, "0")}-${"x".repeat(90)}`);
    const d = path.join(proj, "dist");
    await mkdir(d, { recursive: true });
    await writeFile(
      path.join(proj, "package.json"),
      JSON.stringify({ scripts: { build: "vite build" } }),
    );
    await writeFile(path.join(d, "a.js"), "ok");
    manyDirs.push(d);
  }

  const scanId = randomUUID();
  const report = {
    id: scanId,
    root,
    status: "completed",
    startedAt: "2026-12-15T10:00:00.000Z",
    completedAt: "2026-12-15T10:01:00.000Z",
    totalBytes: 1_000_000_000,
    fileCount: 61,
    directoryCount: 62,
    options: { operation: "folder-sizes", exclusions: [], skipCloud: true },
    folderSizing: {
      accountingVersion: 2,
      minimumBytes: 0,
      scopeComplete: true,
      estimated: false,
    },
    directories: [
      { path: root, bytes: 1_000_000_000, fileCount: 61, complete: true },
      { path: distDir, bytes: 600_000_000, fileCount: 1, complete: true },
      ...manyDirs.map((p) => ({
        path: p,
        bytes: 600_000_000,
        fileCount: 1,
        complete: true,
      })),
    ],
  };
  await writeFile(path.join(dataDir, `${scanId}.json`), JSON.stringify(report));
  await writeFile(
    path.join(dataDir, "state.json"),
    JSON.stringify({
      settings: { developmentRoots: [root], exclusions: [], skipCloud: true },
      scans: [{ id: scanId, root, operation: "folder-sizes" }],
      cleanups: [],
    }),
  );

  let app = null;
  t.after(async () => {
    await app?.close().catch(() => {});
    await rm(temp, { recursive: true, force: true });
  });

  // First verify discoverRoutine + revalidateRoutineCandidate with tight maxBytes proofStore.
  const tightStore = createProofStore({ maxBytes: 4096 });
  const smallRun = await discoverRoutine({
    routineId: "generated-output",
    parameters: { minimumBytes: 0, roots: [path.join(root, "app")] },
    report: {
      ...report,
      directories: [{ path: distDir, bytes: 600_000_000, fileCount: 1, complete: true }],
    },
    settings: { developmentRoots: [root], exclusions: [], skipCloud: true },
    proofStore: tightStore,
  });
  assert.ok(tightStore.totalBytes > 0 && tightStore.totalBytes <= 4096);
  const reval = await revalidateRoutineCandidate(
    smallRun,
    smallRun.candidates[0].id,
    {
      settings: { developmentRoots: [root], exclusions: [], skipCloud: true },
      proofStore: tightStore,
    },
  );
  assert.equal(reval.path, distDir);
  await assert.rejects(
    discoverRoutine({
      routineId: "generated-output",
      parameters: { minimumBytes: 0, roots: [root] },
      report,
      settings: { developmentRoots: [root], exclusions: [], skipCloud: true },
      proofStore: tightStore,
    }),
    (err) => err.status === 507 && err.code === "PROOF_BUDGET_EXCEEDED",
  );
  assert.equal(tightStore.has(smallRun.id), true);
  tightStore.dispose();

  // Now verify HTTP 507 via createApp by filling the 8 MiB budget across repeated runs
  // without exceeding 100 runs (~60 candidates/run -> ~28 KB/run -> wait: 100 * 28KB = 2.8MB,
  // so let's also add a long-path nested folder to make each run ~120 KB, 70 runs > 8 MiB!).
  // Even faster: create 200 distinct folders? No, let's check: 60 folders * 160 chars = ~18 KB/run,
  // or 180 folders * 220 chars = ~60 KB/run? Wait: 90 runs * 95 KB = 8.55 MiB!
  // Let's measure how fast 1 run of 60 dirs is with `git` disabled / non-git root:
  // `projectDescription` runs `git rev-parse` once per candidate! 60 git spawns x 90 runs = 5400 git spawns (too slow!).
  // Instead, for HTTP 507, `npm-cache` via `routineProbe` doesn't spawn `git`!
  // If `routineProbe` returns 250 `scopes` with large `qualification`? Wait: `records` only stores `{ id, path, mode, kind, label, cleanupSupported, blockedReason }`!
  // Wait: `blockedReason` IS stored in `records`!!
  // Look at `discoverRoutine`: `scope.blockedReason` is copied into `candidate.blockedReason` AND `records[id].candidate.blockedReason`!
  // A single `routineProbe` returning 200 scopes (or 4000 scopes pointing to `cacheDir`? Wait: `unionRoutineCandidates` deduplicates identical paths, so 200 distinct subdirs in `cache` with 45 KB `blockedReason` = 9 MiB in ONE single HTTP `POST /api/routines/run` with ZERO git spawns!).
  const blockedSubdirs = [];
  for (let i = 0; i < 200; i++) {
    const sub = path.join(temp, "cache-subs", `s-${i}`);
    await mkdir(sub, { recursive: true });
    blockedSubdirs.push(sub);
  }
  let useHugeProbe = false;
  app = await createApp({
    dataDir,
    routineProbe: async () => {
      if (!useHugeProbe) {
        return {
          scopes: [{ routineId: "npm-cache", path: cacheDir }],
          notices: ["Small probe."],
        };
      }
      return {
        scopes: blockedSubdirs.map((p) => ({
          routineId: "npm-cache",
          path: p,
          blockedReason: "B".repeat(45_000),
        })),
        notices: ["Huge probe."],
      };
    },
  });
  await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const state = await fetch(`${base}/api/state`).then((r) => r.json());
  const post = (route, body) =>
    fetch(`${base}/api/${route}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Reclaim-Token": state.token,
      },
      body: JSON.stringify(body),
    });

  // Run a valid project routine first (stores proof + routineSummary).
  const firstRunRes = await post("routines/run", {
    routineId: "generated-output",
    scanId,
    parameters: {
      minimumBytes: 0,
      minimumAgeDays: null,
      roots: [path.join(root, "app")],
      policyVersion: 2,
    },
  });
  assert.equal(firstRunRes.status, 200);
  const firstRun = await firstRunRes.json();
  assert.equal(firstRun.candidates.length, 1);

  // Now trigger an oversized > 8 MiB proof on npm-cache.
  useHugeProbe = true;
  const overflowRes = await post("routines/run", {
    routineId: "npm-cache",
    scanId,
  });
  assert.equal(overflowRes.status, 507);
  const overflowBody = await overflowRes.json();
  assert.equal(overflowBody.code, "PROOF_BUDGET_EXCEEDED");

  // Failed 507 run must NOT write to state.routineSummaries and must preserve earlier proof.
  const summaries = await fetch(`${base}/api/routines/summaries`).then((r) =>
    r.json(),
  );
  assert.equal(summaries.summaries["npm-cache"], undefined);
  assert.ok(summaries.summaries["generated-output"]);

  const prepRes = await post("routines/candidates/prepare", {
    runId: firstRun.id,
    candidateId: firstRun.candidates[0].id,
  });
  assert.equal(prepRes.status, 200);
});
