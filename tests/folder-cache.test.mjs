import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtemp,
  readdir,
  readFile,
  writeFile,
  mkdir,
  open,
  rm,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  encodeFolderCache,
  saveFolderCache,
  loadFolderCache,
  getFolderCacheMeta,
  computeFolderPolicyKey,
  FOLDER_CACHE_LIMITS,
} from "../server/folder-cache.mjs";

const date = "2026-01-01T00:00:00.000Z";
const nowWithin24h = Date.parse("2026-01-01T12:00:00.000Z");

const row = (name, extra = {}) => ({
  path: name,
  bytes: 8,
  fileCount: 1,
  directoryCount: 1,
  stamp: 10,
  birthStamp: 5,
  complete: true,
  estimated: false,
  measuredAt: date,
  ...extra,
});
const result = (directories, extra = {}) => ({
  directories,
  startedAt: date,
  volumeId: "vol-1",
  rootDirId: "dir-1",
  ...extra,
});
async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), "reclaim-cache-budget-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return {
    root,
    options: { root, volumeId: "vol-1", rootDirId: "dir-1" },
  };
}

test("cache bounds compact records in UTF-8 bytes without serializing irrelevant report data", () => {
  const directories = Array.from({ length: 200 }, (_, i) =>
    row("/é/".repeat(20) + i, {
      unrelated: {
        toJSON() {
          throw Error("must not serialize");
        },
      },
    }),
  );
  const encoded = encodeFolderCache([], result(directories), {
    maxBytes: 1000,
    maxRecords: 8,
    options: { root: "/é" },
  });
  assert(Buffer.byteLength(encoded) <= 1000);
  const parsed = JSON.parse(encoded);
  assert.equal(parsed.version, 2);
  assert.equal(parsed.volumeId, "vol-1");
  assert.equal(parsed.rootDirId, "dir-1");
  assert.equal(parsed.policyKey, computeFolderPolicyKey({ root: "/é" }));
  const records = parsed.records;
  assert(records.length > 0 && records.length < 8);
  assert(!("unrelated" in records[0]));
  assert.equal(
    JSON.parse(
      encodeFolderCache([], result(directories), {
        maxBytes: 8000,
        maxRecords: 2,
        options: { root: "/é" },
      }),
    ).records.length,
    2,
  );
});

test("cache invalidation runs after budget exhaustion and never promotes estimated rows", () => {
  const previous = [row("/bad"), row("/reuse"), row("/bad-estimated")];
  const encoded = encodeFolderCache(
    previous,
    result([
      row("/new"),
      row("/bad", { complete: false }),
      row("/reuse", { estimated: true, bytes: 999 }),
      row("/bad-estimated", { complete: false, estimated: true }),
    ]),
    { maxBytes: 1000, maxRecords: 3, options: { root: "/" } },
  );
  const records = JSON.parse(encoded).records;
  assert.deepEqual(
    records.map((r) => r.path),
    ["/new", "/reuse"],
  );
  assert.equal(records[1].bytes, 8);
  assert.equal(records[1].measuredAt, date);
  const full = JSON.parse(
    encodeFolderCache(
      previous,
      result([row("/new"), row("/bad", { complete: false })]),
      { maxBytes: 1000, maxRecords: 1, options: { root: "/" } },
    ),
  );
  assert.deepEqual(
    full.records.map((r) => r.path),
    ["/new"],
  );
});

test("cache round-trip preserves v2 binding, cleanupChanges seam, fallback state read, and rejects oversized or v1 files", async (t) => {
  const { root, options } = await fixture(t);
  await saveFolderCache(root, options, [], result([row(root)]));
  const loaded = await loadFolderCache(root, options, { now: nowWithin24h });
  assert.equal(loaded.length, 1);
  assert.equal(getFolderCacheMeta(loaded).version, 2);
  assert.equal(getFolderCacheMeta(loaded).volumeId, "vol-1");
  assert.equal(getFolderCacheMeta(loaded).rootDirId, "dir-1");

  // Explicit cleanupChanges skips state.json even if state.json is corrupt
  await writeFile(path.join(root, "state.json"), "{not-json");
  assert.equal(
    (
      await loadFolderCache(root, options, {
        cleanupChanges: [],
        now: nowWithin24h,
      })
    ).length,
    1,
  );
  assert.deepEqual(
    await loadFolderCache(root, options, {
      cleanupChanges: [
        { path: root, changedAt: Date.parse("2026-01-01T00:00:00.000Z") },
      ],
      now: nowWithin24h,
    }),
    [],
  );

  // Fallback to bounded state.json when cleanupChanges is omitted
  await writeFile(
    path.join(root, "state.json"),
    JSON.stringify({
      cleanups: [{ path: root, completedAt: "2026-02-01T00:00:00.000Z" }],
    }),
  );
  assert.deepEqual(
    await loadFolderCache(root, options, { now: nowWithin24h }),
    [],
  );
  await rm(path.join(root, "state.json"));

  // Identity mismatch and legacy v1 files are rejected with explicit metadata
  assert.deepEqual(
    await loadFolderCache(
      root,
      { ...options, volumeId: "vol-other" },
      { cleanupChanges: [], now: nowWithin24h },
    ),
    [],
  );

  const file = path.join(
    root,
    "intelligence",
    (await readdir(path.join(root, "intelligence")))[0],
  );
  await writeFile(file, JSON.stringify({ version: 1, records: [row(root)] }));
  const v1Rejected = await loadFolderCache(root, options, {
    cleanupChanges: [],
    now: nowWithin24h,
  });
  assert.deepEqual(v1Rejected, []);
  assert.equal(getFolderCacheMeta(v1Rejected).status, "rejected");
  assert.match(getFolderCacheMeta(v1Rejected).reason, /legacy v1/i);

  const handle = await open(file, "w");
  await handle.truncate(FOLDER_CACHE_LIMITS.maxBytes + 1);
  await handle.close();
  assert.deepEqual(
    await loadFolderCache(root, options, {
      cleanupChanges: [],
      now: nowWithin24h,
    }),
    [],
  );

  await saveFolderCache(root, options, [], result([row(root)]));
  assert.equal(
    (
      await loadFolderCache(root, options, {
        cleanupChanges: [],
        now: nowWithin24h,
      })
    ).length,
    1,
  );
});

test("failed cache preparation preserves existing cache and rename failure cleans only its own temporary file", async (t) => {
  const { root, options } = await fixture(t);
  await saveFolderCache(root, options, [], result([row(root)]));
  const dir = path.join(root, "intelligence");
  const file = path.join(dir, (await readdir(dir))[0]);
  const before = await readFile(file);
  await assert.rejects(
    saveFolderCache(root, options, [], {
      get directories() {
        throw Error("fixture failure");
      },
    }),
  );
  assert.deepEqual(await readFile(file), before);
  await rm(file);
  await mkdir(file);
  await writeFile(path.join(file, "sentinel"), "unchanged");
  await assert.rejects(saveFolderCache(root, options, [], result([row(root)])));
  assert.deepEqual(await readdir(dir), [path.basename(file)]);
  assert.equal(
    await readFile(path.join(file, "sentinel"), "utf8"),
    "unchanged",
  );
});
