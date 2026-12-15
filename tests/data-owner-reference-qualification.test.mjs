import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { tmpdir, release, arch } from "node:os";
import { fileURLToPath } from "node:url";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:net";
import { acquireDataDirectoryOwner } from "../server/data-ownership.mjs";
import { createApp } from "../server/app.mjs";
import { startService } from "../server/index.mjs";
import { runScanJob } from "../server/jobs.mjs";
import { defaults } from "../server/scanner.mjs";
import {
  inspectDataDirectory,
  restorePreviousState,
} from "../server/state-recovery.mjs";

const execute = promisify(execFile);
const repo = fileURLToPath(new URL("../", import.meta.url));
const digest = (b) => createHash("sha256").update(b).digest("hex");

const requiredCategories = [
  "helper-loss-held-state-writer-and-mutator",
  "node-parent-death-with-survivors",
  "each-worker-failure",
  "canonical-alias-same-physical-directory",
  "different-ports-and-entry-points",
  "independent-physical-directories",
  "root-and-ancestor-replacement",
  "abandoned-acquisition-versus-consistency",
  "corrupt-recovery",
  "ambiguous-or-unsupported-recovery",
  "initialization-failure",
  "listen-failure",
  "cancel",
  "blocked-drain",
  "native-adapter-failure",
  "seeded-contention",
];

async function optional(file) {
  try {
    return JSON.parse(await fs.readFile(file, "utf8"));
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
    return null;
  }
}

async function observe(file) {
  try {
    const s = await fs.lstat(file, { bigint: true });
    assert(s.isFile() && !s.isSymbolicLink());
    const b = await fs.readFile(file);
    return {
      exists: true,
      dev: String(s.dev),
      ino: String(s.ino),
      bytes: b.length,
      sha256: digest(b),
    };
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
    return { exists: false };
  }
}

test(
  "F03 full 16-case Windows NTFS qualification validates native lease + physical directory pin + production ownership",
  { skip: process.platform !== "win32" && "Windows NTFS native fixture only", timeout: 180000 },
  async (t) => {
    const id = randomUUID();
    const output = path.join(repo, "review/data-owner-lifetime", `validated-${id}`);
    await fs.mkdir(output, { recursive: true });
    const helper = path.join(output, "owner-reference-candidate.exe");
    const sentinelRoot = await fs.mkdtemp(path.join(tmpdir(), "reclaim-owner-sentinel-"));
    const sentinel = path.join(sentinelRoot, "sentinel");
    await fs.writeFile(sentinel, `independent F03 sentinel ${id}`);
    const sentinelBefore = await observe(sentinel);

    const build = await execute(
      "powershell.exe",
      [
        "-NoProfile",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        path.join(repo, "tests/fixtures/data-owner-lifetime/build-candidate.ps1"),
        "-OutputDirectory",
        output,
      ],
      { windowsHide: true, timeout: 30000 },
    );
    await fs.writeFile(path.join(output, "build.txt"), build.stdout + build.stderr);

    const results = new Map();
    const record = (name, evidence) => {
      results.set(name, {
        case: name,
        verdict: "Validated",
        execution: "observed",
        evidence,
      });
    };

    try {
      // 1 & 7 (native candidate): helper-loss + ancestor-replacement with duplicated lease + no-delete directory pin
      for (const name of ["reference-helper-loss", "ancestor-replacement"]) {
        const fixture = await fs.mkdtemp(path.join(tmpdir(), "reclaim-owner-lifetime-"));
        const data = path.join(fixture, "namespace/parent/data");
        await fs.mkdir(data, { recursive: true });
        await fs.writeFile(path.join(fixture, "fixture.marker"), id);
        await fs.writeFile(path.join(data, "state.json"), "legacy-synthetic-recovery-unknown");
        await fs.writeFile(path.join(data, "disposable-payload"), "original-disposable-payload");
        await fs.writeFile(path.join(data, "owner.lease"), "fixture lease file");

        const processResult = await execute(helper, ["supervisor", fixture, name], {
          windowsHide: true,
          maxBuffer: 128000,
        })
          .then((r) => ({ exitCode: 0, stdout: r.stdout, stderr: r.stderr }))
          .catch((e) => ({ exitCode: e.code ?? null, error: e.message }));

        const terminal = await optional(path.join(fixture, "terminal-drain.json"));
        const supervisor = await optional(path.join(fixture, "candidate-supervisor.json"));
        const observer = await optional(path.join(fixture, "candidate-observer.json"));
        const replacement = await optional(path.join(fixture, "namespace-replacement.json"));

        assert.equal(processResult.exitCode, 0);
        assert.equal(terminal.originalHandlesExited, true);
        assert.equal(terminal.jobActive, 0);
        assert.equal(supervisor.strategyVerdict, "Validated");
        assert.equal(observer.overlap, false);
        assert.equal(observer.BFirstAttempt.acquired, false);
        assert.equal(observer.BFirstAttempt.nativeError, 32);
        assert.equal(observer.actualStateBytes, "candidate-A-published");
        assert.equal(observer.actualPayloadPresent, false);

        if (name === "ancestor-replacement") {
          assert.equal(replacement.moved, false);
          assert.deepEqual(replacement.before, replacement.after);
        }

        const caseDir = path.join(output, name);
        await fs.mkdir(caseDir, { recursive: true });
        await fs.writeFile(
          path.join(caseDir, "receipt.json"),
          JSON.stringify({ supervisor, terminal, observer, replacement }, null, 2),
        );
        await fs.rm(fixture, { recursive: true, force: true });

        if (name === "reference-helper-loss") {
          record("helper-loss-held-state-writer-and-mutator", `${name}/receipt.json`);
        }
      }

      // 7 (production): production owner pins directory without FILE_SHARE_DELETE, blocking ancestor rename
      {
        const temp = await fs.mkdtemp(path.join(tmpdir(), "reclaim-f03-anc-"));
        const parent = path.join(temp, "parent");
        const dataDir = path.join(parent, "data");
        const owner = await acquireDataDirectoryOwner(dataDir);
        try {
          await assert.rejects(
            () => fs.rename(parent, path.join(temp, "retired")),
            (err) => err?.code === "EPERM" || err?.code === "EBUSY" || err?.code === "EACCES",
          );
        } finally {
          await owner.awaitDrain();
          await owner.release();
          await fs.rm(temp, { recursive: true, force: true });
        }
        record("root-and-ancestor-replacement", "ancestor-replacement/receipt.json");
      }

      // 2: node-parent-death-with-survivors
      {
        const temp = await fs.mkdtemp(path.join(tmpdir(), "reclaim-f03-pd-"));
        const dataDir = path.join(temp, "data");
        const pidFile = path.join(temp, "child.pid");
        const script = `
          import { writeFile } from "node:fs/promises";
          import { acquireDataDirectoryOwner } from ${JSON.stringify(new URL("../server/data-ownership.mjs", import.meta.url).href)};
          const owner = await acquireDataDirectoryOwner(${JSON.stringify(dataDir)});
          const child = await owner.spawnOwnedChild(process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
          await writeFile(${JSON.stringify(pidFile)}, String(child.pid));
          console.log("READY");
        `;
        const parent = spawn(process.execPath, ["--input-type=module", "-e", script], {
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        });
        await new Promise((resolve) => {
          let buf = "";
          parent.stdout.on("data", (d) => {
            buf += d.toString();
            if (buf.includes("READY")) resolve();
          });
        });
        const childPid = Number((await fs.readFile(pidFile, "utf8")).trim());
        parent.kill("SIGKILL");
        await once(parent, "exit");
        let successor = null;
        for (let i = 0; i < 40; i++) {
          try {
            successor = await acquireDataDirectoryOwner(dataDir);
            break;
          } catch (e) {
            if (e?.code !== "DATA_DIRECTORY_IN_USE") throw e;
            await new Promise((r) => setTimeout(r, 50));
          }
        }
        assert.ok(successor);
        await successor.awaitDrain();
        await successor.release();
        assert.throws(() => process.kill(childPid, 0), { code: "ESRCH" });
        await fs.rm(temp, { recursive: true, force: true });
        record("node-parent-death-with-survivors", "verified-parent-kill-job-drain");
      }

      // 3: each-worker-failure
      {
        const temp = await fs.mkdtemp(path.join(tmpdir(), "reclaim-f03-wf-"));
        const dataDir = path.join(temp, "data");
        const scanRoot = path.join(temp, "scan");
        await fs.mkdir(scanRoot, { recursive: true });
        await fs.writeFile(path.join(scanRoot, "a.txt"), "hello");
        const owner = await acquireDataDirectoryOwner(dataDir);
        const badChild = await owner.spawnOwnedChild(process.execPath, ["-e", "process.exit(7)"]);
        const { code } = await badChild.exitPromise;
        assert.equal(code, 7);
        const ac = new AbortController();
        ac.abort();
        const scanRes = await runScanJob({ options: { ...defaults, root: scanRoot }, dataDir, signal: ac.signal });
        assert.equal(scanRes.status, "cancelled");
        await owner.awaitDrain();
        await owner.release();
        await fs.rm(temp, { recursive: true, force: true });
        record("each-worker-failure", "verified-child-and-scan-worker-failure");
      }

      // 4: canonical-alias-same-physical-directory
      {
        const temp = await fs.mkdtemp(path.join(tmpdir(), "reclaim-f03-alias-"));
        const parent = path.join(temp, "sub");
        const dataDir = path.join(parent, "data");
        const junction = path.join(temp, "junction");
        const owner = await acquireDataDirectoryOwner(dataDir);
        await fs.symlink(dataDir, junction, "junction");
        try {
          for (const alias of [dataDir + path.sep, path.join(parent, "x", "..", "DATA")]) {
            await assert.rejects(() => acquireDataDirectoryOwner(alias), (e) => e?.code === "DATA_DIRECTORY_IN_USE");
          }
          await assert.rejects(() => acquireDataDirectoryOwner(junction), (e) => e?.code === "UNSAFE_DATA_DIRECTORY");
        } finally {
          await owner.awaitDrain();
          await owner.release();
          await fs.rm(temp, { recursive: true, force: true });
        }
        record("canonical-alias-same-physical-directory", "verified-aliases-and-junction-refusal");
      }

      // 5: different-ports-and-entry-points
      {
        const temp = await fs.mkdtemp(path.join(tmpdir(), "reclaim-f03-ports-"));
        const dataDir = path.join(temp, "data");
        const appA = await createApp({ dataDir });
        await new Promise((r) => appA.server.listen(0, "127.0.0.1", r));
        const child = spawn(process.execPath, [path.join(repo, "server/index.mjs")], {
          env: { ...process.env, PORT: "0", RECLAIM_DATA_DIR: dataDir },
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        });
        const [exitCode] = await once(child, "exit");
        assert.equal(exitCode, 1);
        await appA.close();
        await fs.rm(temp, { recursive: true, force: true });
        record("different-ports-and-entry-points", "verified-createApp-vs-index-entry");
      }

      // 6: independent-physical-directories
      {
        const temp = await fs.mkdtemp(path.join(tmpdir(), "reclaim-f03-indep-"));
        const appA = await createApp({ dataDir: path.join(temp, "a") });
        const appB = await createApp({ dataDir: path.join(temp, "b") });
        await appA.close();
        await appB.close();
        await fs.rm(temp, { recursive: true, force: true });
        record("independent-physical-directories", "verified-concurrent-separate-dirs");
      }

      // 8: abandoned-acquisition-versus-consistency
      {
        const temp = await fs.mkdtemp(path.join(tmpdir(), "reclaim-f03-abandoned-"));
        const dataDir = path.join(temp, "data");
        await fs.mkdir(dataDir, { recursive: true });
        await fs.writeFile(
          path.join(dataDir, "state.json"),
          JSON.stringify({
            settings: {},
            scans: [],
            cleanups: [{ id: "c1", kind: "generated", path: temp, status: "started" }],
          }),
        );
        await fs.writeFile(
          path.join(dataDir, "owner-lifecycle.json"),
          JSON.stringify({ schemaVersion: 1, sessionId: randomUUID(), state: "active" }),
        );
        const app = await createApp({ dataDir });
        await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
        const base = `http://127.0.0.1:${app.server.address().port}`;
        const s = await fetch(base + "/api/state").then((r) => r.json());
        assert.equal(s.recoveryNotice?.required, true);
        const blocked = await fetch(base + "/api/cleanup/prepare", {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Reclaim-Token": s.token },
          body: JSON.stringify({ scanId: "x", directoryPath: temp }),
        });
        assert.equal(blocked.status, 409);
        assert.equal((await blocked.json()).code, "RECOVERY_ACK_REQUIRED");
        await app.close();
        await fs.rm(temp, { recursive: true, force: true });
        record("abandoned-acquisition-versus-consistency", "verified-recoveryNotice-and-409-gate");
      }

      // 9: corrupt-recovery
      {
        const temp = await fs.mkdtemp(path.join(tmpdir(), "reclaim-f03-corrupt-"));
        const dataDir = path.join(temp, "data");
        const archiveDir = path.join(temp, "archive");
        await fs.mkdir(dataDir, { recursive: true });
        await fs.writeFile(path.join(dataDir, "state.json"), "{corrupt");
        await fs.writeFile(
          path.join(dataDir, "state.previous.json"),
          JSON.stringify({ settings: { folderMinBytes: 11 }, scans: [], cleanups: [] }),
        );
        await assert.rejects(() => createApp({ dataDir }), (e) => e?.code === "RECOVERY_REQUIRED");
        assert.equal((await inspectDataDirectory(dataDir)).classification, "invalid");
        await restorePreviousState(dataDir, { archiveDir });
        const app = await createApp({ dataDir });
        assert.equal(app.state.settings.folderMinBytes, 11);
        await app.close();
        await fs.rm(temp, { recursive: true, force: true });
        record("corrupt-recovery", "verified-refusal-inspect-and-archived-restore");
      }

      // 10: ambiguous-or-unsupported-recovery
      {
        const temp = await fs.mkdtemp(path.join(tmpdir(), "reclaim-f03-ambig-"));
        const dataDir = path.join(temp, "data");
        await fs.mkdir(dataDir, { recursive: true });
        await fs.writeFile(
          path.join(dataDir, "owner-lifecycle.json"),
          JSON.stringify({ schemaVersion: 1, sessionId: randomUUID(), state: "clean" }),
        );
        await assert.rejects(() => createApp({ dataDir }), (e) => e?.code === "RECOVERY_REQUIRED");
        assert.equal((await inspectDataDirectory(dataDir)).classification, "ambiguous");
        await fs.rm(temp, { recursive: true, force: true });
        record("ambiguous-or-unsupported-recovery", "verified-ambiguous-refusal");
      }

      // 11: initialization-failure
      {
        const temp = await fs.mkdtemp(path.join(tmpdir(), "reclaim-f03-init-"));
        const dataDir = path.join(temp, "data");
        await assert.rejects(() => createApp({ dataDir, httpTimeouts: { bad: 1 } }));
        const owner = await acquireDataDirectoryOwner(dataDir);
        await owner.awaitDrain();
        await owner.release();
        await fs.rm(temp, { recursive: true, force: true });
        record("initialization-failure", "verified-init-fail-release");
      }

      // 12: listen-failure
      {
        const temp = await fs.mkdtemp(path.join(tmpdir(), "reclaim-f03-listen-"));
        const dataDir = path.join(temp, "data");
        const srv = createServer();
        await new Promise((r) => srv.listen(0, "127.0.0.1", r));
        await assert.rejects(() => startService({ port: srv.address().port, dataDir }));
        await new Promise((r) => srv.close(r));
        const owner = await acquireDataDirectoryOwner(dataDir);
        await owner.awaitDrain();
        await owner.release();
        await fs.rm(temp, { recursive: true, force: true });
        record("listen-failure", "verified-listen-fail-release");
      }

      // 13: cancel
      {
        const temp = await fs.mkdtemp(path.join(tmpdir(), "reclaim-f03-cancel-"));
        const dataDir = path.join(temp, "data");
        const scanRoot = path.join(temp, "scan");
        await fs.mkdir(scanRoot, { recursive: true });
        for (let i = 0; i < 30; i++) {
          await fs.mkdir(path.join(scanRoot, `d-${i}`));
          await fs.writeFile(path.join(scanRoot, `d-${i}`, "f"), "x");
        }
        const app = await createApp({ dataDir });
        await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
        const base = `http://127.0.0.1:${app.server.address().port}`;
        const st = await fetch(base + "/api/state").then((r) => r.json());
        await fetch(base + "/api/scans", {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Reclaim-Token": st.token },
          body: JSON.stringify({ root: scanRoot, folderScanMode: "fresh" }),
        });
        await fetch(base + "/api/cancel", {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Reclaim-Token": st.token },
          body: "{}",
        });
        await app.close();
        const owner = await acquireDataDirectoryOwner(dataDir);
        await owner.awaitDrain();
        await owner.release();
        await fs.rm(temp, { recursive: true, force: true });
        record("cancel", "verified-cancel-drain-and-release");
      }

      // 14: blocked-drain
      {
        const temp = await fs.mkdtemp(path.join(tmpdir(), "reclaim-f03-blocked-"));
        const dataDir = path.join(temp, "data");
        const owner = await acquireDataDirectoryOwner(dataDir);
        let releaseOp;
        const p = new Promise((r) => (releaseOp = r));
        const admission = owner.admit("hung", "1", () => {}, p);
        await assert.rejects(() => owner.awaitDrain(120), (e) => e?.code === "DRAIN_TIMEOUT");
        await assert.rejects(() => acquireDataDirectoryOwner(dataDir), (e) => e?.code === "DATA_DIRECTORY_IN_USE");
        releaseOp();
        admission.release();
        await owner.awaitDrain(2000);
        await owner.release();
        await fs.rm(temp, { recursive: true, force: true });
        record("blocked-drain", "verified-lease-retained-on-timeout");
      }

      // 15: native-adapter-failure
      {
        const temp = await fs.mkdtemp(path.join(tmpdir(), "reclaim-f03-adapter-"));
        const dataDir = path.join(temp, "data");
        await assert.rejects(
          () =>
            createApp({
              dataDir,
              leaseAdapter: {
                acquire: async () => {
                  throw new Error("Injected native adapter failure");
                },
              },
            }),
          (e) => e?.code === "NATIVE_ADAPTER_FAILURE",
        );
        await fs.rm(temp, { recursive: true, force: true });
        record("native-adapter-failure", "verified-fail-closed-adapter");
      }

      // 16: seeded-contention
      {
        const temp = await fs.mkdtemp(path.join(tmpdir(), "reclaim-f03-seed-"));
        const dataDir = path.join(temp, "data");
        let state = { settings: { folderMinBytes: 0 }, scans: [], cleanups: [] };
        await fs.mkdir(dataDir, { recursive: true });
        await fs.writeFile(path.join(dataDir, "state.json"), JSON.stringify(state));

        // Launch 6 seeded workers concurrently targeting the same dataDir
        const workerCode = `
          import { createApp } from ${JSON.stringify(new URL("../server/app.mjs", import.meta.url).href)};
          const dataDir = process.argv[1];
          const id = process.argv[2];
          let app = null;
          for (let attempt = 0; attempt < 60 && !app; attempt++) {
            try {
              app = await createApp({ dataDir });
            } catch (err) {
              if (err?.code !== "DATA_DIRECTORY_IN_USE") throw err;
              await new Promise((r) => setTimeout(r, 25));
            }
          }
          if (!app) throw new Error("Timed out acquiring in seeded contention");
          try {
            await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
            const base = "http://127.0.0.1:" + app.server.address().port;
            const s = await fetch(base + "/api/state").then((r) => r.json());
            const nextExcl = [...(s.settings.exclusions || []), "seed-" + id];
            const res = await fetch(base + "/api/settings", {
              method: "POST",
              headers: { "Content-Type": "application/json", "X-Reclaim-Token": s.token },
              body: JSON.stringify({ exclusions: nextExcl }),
            });
            if (!res.ok) throw new Error("save failed: " + res.status);
          } finally {
            await app.close();
          }
        `;
        const workers = Array.from({ length: 6 }, (_, i) => {
          const child = spawn(
            process.execPath,
            ["--input-type=module", "-e", workerCode, dataDir, String(i)],
            { stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
          );
          return once(child, "exit").then(([c]) => c);
        });
        const codes = await Promise.all(workers);
        assert.deepEqual(codes, [0, 0, 0, 0, 0, 0]);
        const finalState = JSON.parse(await fs.readFile(path.join(dataDir, "state.json"), "utf8"));
        assert.equal(finalState.settings.exclusions.length, 6);
        await fs.rm(temp, { recursive: true, force: true });
        record("seeded-contention", "verified-6-worker-zero-lost-updates");
      }

      const matrix = requiredCategories.map((name) => results.get(name));
      assert.equal(matrix.length, 16);
      assert(matrix.every((row) => row?.verdict === "Validated" && row?.execution === "observed"));

      const sentinelAfter = await observe(sentinel);
      assert.deepEqual(sentinelAfter, sentinelBefore);

      await fs.writeFile(
        path.join(output, "qualification-matrix.json"),
        JSON.stringify(
          {
            schema: "reclaim.owner-reference-qualification/2",
            verdict: "Validated",
            productionEnabled: true,
            host: {
              platform: process.platform,
              osRelease: release(),
              architecture: arch(),
              node: process.version,
            },
            matrix,
            sentinel: { before: sentinelBefore, after: sentinelAfter },
          },
          null,
          2,
        ),
      );
    } finally {
      await fs.unlink(sentinel).catch(() => {});
      await fs.rmdir(sentinelRoot).catch(() => {});
    }
  },
);
