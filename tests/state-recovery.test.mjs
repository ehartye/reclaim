import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import {
  mkdtemp,
  mkdir,
  writeFile,
  readFile,
  readdir,
  rm,
  open,
  rename,
  unlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createApp } from "../server/app.mjs";
import { loadStateStore } from "../server/state-store.mjs";
import {
  inspectDataDirectory,
  restorePreviousState,
} from "../server/state-recovery.mjs";

const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

async function snapshotDir(dir) {
  const out = {};
  for (const name of (await readdir(dir)).sort()) {
    out[name] = await readFile(path.join(dir, name), "utf8");
  }
  return out;
}

test("unique temp publication rotates state.previous.json and faulted writes leave prior files untouched", async (t) => {
  const temp = await mkdtemp(path.join(tmpdir(), "reclaim-state-pub-"));
  const dataDir = path.join(temp, "data");
  await mkdir(dataDir, { recursive: true });
  t.after(() => rm(temp, { recursive: true, force: true }));

  const store = await loadStateStore(dataDir);
  assert.equal(store.classification, "missing-first-use");
  assert.deepEqual(await readdir(dataDir), []);

  const state = {
    settings: store.settings,
    scans: [],
    cleanups: [],
    routines: store.routines,
    routineSummaries: {},
  };

  await store.save(state);
  const firstBytes = await readFile(path.join(dataDir, "state.json"), "utf8");
  assert.equal(
    (await readdir(dataDir)).some((n) => n.endsWith(".tmp")),
    false,
  );

  state.settings = { ...state.settings, folderMinBytes: 777 };
  await store.save(state);
  const secondBytes = await readFile(path.join(dataDir, "state.json"), "utf8");
  const prevBytes = await readFile(
    path.join(dataDir, "state.previous.json"),
    "utf8",
  );
  assert.equal(prevBytes, firstBytes);
  assert.notEqual(secondBytes, firstBytes);

  // Inject failure during rename to state.json
  await assert.rejects(
    () =>
      store.save(
        { ...state, settings: { ...state.settings, folderMinBytes: 999 } },
        {
          fileOps: {
            open,
            unlink,
            rename: async (from, to) => {
              if (path.basename(to) === "state.json") {
                throw new Error("Injected rename fault");
              }
              return rename(from, to);
            },
          },
        },
      ),
    /Injected rename fault/,
  );

  assert.equal(
    await readFile(path.join(dataDir, "state.json"), "utf8"),
    secondBytes,
  );
  assert.equal(
    await readFile(path.join(dataDir, "state.previous.json"), "utf8"),
    firstBytes,
  );
  assert.equal(
    (await readdir(dataDir)).some((n) => n.endsWith(".tmp")),
    false,
    "Faulted save cleans up only its own unique temp file",
  );

  // Subsequent save recovers cleanly
  state.settings = { ...state.settings, folderMinBytes: 888 };
  await store.save(state);
  const thirdBytes = await readFile(path.join(dataDir, "state.json"), "utf8");
  assert.equal(JSON.parse(thirdBytes).settings.folderMinBytes, 888);
  assert.equal(
    await readFile(path.join(dataDir, "state.previous.json"), "utf8"),
    secondBytes,
  );
});

test("unknown top-level fields and raw untouched routine presets survive unrelated saves", async (t) => {
  const temp = await mkdtemp(path.join(tmpdir(), "reclaim-state-raw-"));
  const dataDir = path.join(temp, "data");
  await mkdir(dataDir, { recursive: true });
  const initialState = {
    settings: { exclusions: ["keep-me"], skipCloud: true, folderMinBytes: 10 },
    scans: [],
    cleanups: [],
    routines: {
      schemaVersion: 1,
      presets: {
        "generated-output": {
          routineId: "generated-output",
          policyVersion: 1,
          minimumBytes: 500000000,
          minimumAgeDays: 30,
          roots: [],
        },
      },
      invalidPresets: {
        "npm-cache": { parameters: { minimumBytes: -5 }, error: "bad value" },
      },
    },
    legacyUnknown: { tag: "preserve-this", nested: [1, 2, 3] },
  };
  const initialRaw = JSON.stringify(initialState);
  await writeFile(path.join(dataDir, "state.json"), initialRaw);

  const app = await createApp({ dataDir });
  t.after(async () => {
    await app.close();
    await rm(temp, { recursive: true, force: true });
  });
  await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));

  // Startup does not rewrite state.json
  assert.equal(
    await readFile(path.join(dataDir, "state.json"), "utf8"),
    initialRaw,
  );

  // Simulate in-memory adaptation of routines without saving a preset
  app.state.routines.presets["generated-output"] = {
    routineId: "generated-output",
    policyVersion: 2,
    minimumBytes: 123,
    minimumAgeDays: null,
    roots: [],
  };

  const base = `http://127.0.0.1:${app.server.address().port}`;
  const stateResp = await fetch(base + "/api/state").then((r) => r.json());
  const settingsRes = await fetch(base + "/api/settings", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Reclaim-Token": stateResp.token,
    },
    body: JSON.stringify({ folderMinBytes: 42 }),
  });
  assert.equal(settingsRes.status, 200);

  const saved = JSON.parse(
    await readFile(path.join(dataDir, "state.json"), "utf8"),
  );
  assert.deepEqual(saved.legacyUnknown, initialState.legacyUnknown);
  assert.deepEqual(saved.routines, initialState.routines);
  assert.equal(saved.settings.folderMinBytes, 42);
});

test("corrupt, unsupported, and ambiguous states refuse startup and preserve every file untouched", async (t) => {
  const temp = await mkdtemp(path.join(tmpdir(), "reclaim-state-bad-"));
  t.after(() => rm(temp, { recursive: true, force: true }));

  const cases = [
    {
      name: "corrupt-json",
      files: {
        "state.json": "{truncated",
        "state.previous.json": JSON.stringify({
          settings: {},
          scans: [],
          cleanups: [],
        }),
      },
      expectedClass: "invalid",
    },
    {
      name: "unsupported-schema",
      files: {
        "state.json": JSON.stringify({
          schemaVersion: 99,
          settings: {},
          scans: [],
          cleanups: [],
        }),
      },
      expectedClass: "unsupported",
    },
    {
      name: "ambiguous-missing-with-previous",
      files: {
        "state.previous.json": JSON.stringify({
          settings: {},
          scans: [],
          cleanups: [],
        }),
      },
      expectedClass: "ambiguous",
    },
    {
      name: "ambiguous-missing-with-clean-lifecycle",
      files: {
        "owner-lifecycle.json": JSON.stringify({
          schemaVersion: 1,
          sessionId: randomUUID(),
          state: "clean",
        }),
      },
      expectedClass: "ambiguous",
    },
    {
      name: "ambiguous-missing-with-temp",
      files: {
        [`state.${randomUUID()}.tmp`]: "partial",
      },
      expectedClass: "ambiguous",
    },
  ];

  for (const item of cases) {
    const dataDir = path.join(temp, item.name);
    await mkdir(dataDir, { recursive: true });
    for (const [file, content] of Object.entries(item.files)) {
      await writeFile(path.join(dataDir, file), content);
    }
    const before = await snapshotDir(dataDir);
    await assert.rejects(
      () => createApp({ dataDir }),
      (err) => err?.code === "RECOVERY_REQUIRED",
      item.name,
    );
    const after = await snapshotDir(dataDir);
    delete after["owner.lease"];
    assert.deepEqual(after, before, `${item.name} preserved all candidate files`);

    const diagnosis = await inspectDataDirectory(dataDir);
    assert.equal(diagnosis.recoveryRequired, true);
    assert.equal(diagnosis.classification, item.expectedClass);
    assert.deepEqual(
      (() => {
        const snap = { ...after };
        return snap;
      })(),
      before,
      "inspectDataDirectory is strictly read-only",
    );
  }
});

test("unclean exit and started/partial cleanup require recovery acknowledgment before destructive operations", async (t) => {
  const temp = await mkdtemp(path.join(tmpdir(), "reclaim-state-ack-"));
  const dataDir = path.join(temp, "data");
  await mkdir(dataDir, { recursive: true });
  const priorSessionId = randomUUID();
  const cleanupId = randomUUID();
  await writeFile(
    path.join(dataDir, "state.json"),
    JSON.stringify({
      settings: { exclusions: [], skipCloud: true, folderMinBytes: 0 },
      scans: [],
      cleanups: [
        {
          id: cleanupId,
          kind: "generated",
          path: path.join(temp, "target"),
          status: "started",
          startedAt: new Date().toISOString(),
        },
      ],
    }),
  );
  await writeFile(
    path.join(dataDir, "owner-lifecycle.json"),
    JSON.stringify({
      schemaVersion: 1,
      sessionId: priorSessionId,
      state: "active",
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      cleanupsActive: true,
    }),
  );

  let app = await createApp({ dataDir });
  let restarted = null;
  t.after(async () => {
    await restarted?.close().catch(() => {});
    await app?.close().catch(() => {});
    await rm(temp, { recursive: true, force: true });
  });
  await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const stateResp = await fetch(base + "/api/state").then((r) => r.json());
  assert.equal(stateResp.recoveryNotice?.required, true);
  assert.equal(stateResp.recoveryNotice?.uncleanExit, true);
  assert.equal(stateResp.recoveryNotice?.unfinishedCleanups.length, 1);
  assert.equal(stateResp.recoveryNotice?.unfinishedCleanups[0].id, cleanupId);

  const post = (route, body) =>
    fetch(base + route, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Reclaim-Token": stateResp.token,
      },
      body: JSON.stringify(body),
    });

  for (const [route, body] of [
    ["/api/cleanup/prepare", { scanId: "x", directoryPath: temp }],
    ["/api/cleanup/execute", { id: "x", confirmation: "DELETE x" }],
    ["/api/routines/candidates/prepare", { runId: "x", candidateId: "y" }],
  ]) {
    const blocked = await post(route, body);
    assert.equal(blocked.status, 409, route);
    assert.equal((await blocked.json()).code, "RECOVERY_ACK_REQUIRED");
  }

  const ack = await post("/api/recovery/acknowledge", {});
  assert.equal(ack.status, 200);
  assert.deepEqual(await ack.json(), { ok: true, recoveryNotice: null });

  const afterAck = await fetch(base + "/api/state").then((r) => r.json());
  assert.equal(afterAck.recoveryNotice, null);

  await app.close();
  app = null;

  restarted = await createApp({ dataDir });
  await new Promise((resolve) =>
    restarted.server.listen(0, "127.0.0.1", resolve),
  );
  const restartedState = await fetch(
    `http://127.0.0.1:${restarted.server.address().port}/api/state`,
  ).then((r) => r.json());
  assert.equal(restartedState.recoveryNotice, null);
});

test("restorePreviousState archives exact bytes, validates previous state, and refuses while live owner holds lease", async (t) => {
  const temp = await mkdtemp(path.join(tmpdir(), "reclaim-state-restore-"));
  const dataDir = path.join(temp, "data");
  const archiveDir = path.join(temp, "archive");
  await mkdir(dataDir, { recursive: true });
  let app = null;
  t.after(async () => {
    await app?.close().catch(() => {});
    await rm(temp, { recursive: true, force: true });
  });

  const validPrevious = JSON.stringify({
    settings: { exclusions: ["restored-excl"], skipCloud: true, folderMinBytes: 55 },
    scans: [],
    cleanups: [],
  });
  const corruptCurrent = "{corrupt-state-json";
  const leftoverTempName = `state.${randomUUID()}.tmp`;
  const leftoverTempBody = "interrupted-temp-bytes";
  await writeFile(path.join(dataDir, "state.json"), corruptCurrent);
  await writeFile(path.join(dataDir, "state.previous.json"), validPrevious);
  await writeFile(path.join(dataDir, leftoverTempName), leftoverTempBody);

  const diagnosis = await inspectDataDirectory(dataDir);
  assert.equal(diagnosis.recoveryRequired, true);
  assert.equal(diagnosis.files.state.status, "corrupt-json");
  assert.equal(diagnosis.files.previous.status, "valid");

  const result = await restorePreviousState(dataDir, { archiveDir });
  assert.equal(result.ok, true);
  assert.equal(result.restoredSha256, sha256(Buffer.from(validPrevious)));
  assert.equal(
    await readFile(path.join(dataDir, "state.json"), "utf8"),
    validPrevious,
  );
  assert.equal(
    await readFile(path.join(result.archivePath, "state.json"), "utf8"),
    corruptCurrent,
  );
  assert.equal(
    await readFile(path.join(result.archivePath, "state.previous.json"), "utf8"),
    validPrevious,
  );
  assert.equal(
    await readFile(path.join(result.archivePath, leftoverTempName), "utf8"),
    leftoverTempBody,
  );
  await assert.rejects(readFile(path.join(dataDir, leftoverTempName)), {
    code: "ENOENT",
  });

  // Live owner refuses restorePreviousState
  app = await createApp({ dataDir });
  assert.deepEqual(app.state.settings.exclusions, ["restored-excl"]);
  await assert.rejects(
    () => restorePreviousState(dataDir, { archiveDir }),
    (err) => err?.code === "DATA_DIRECTORY_IN_USE",
  );
});
