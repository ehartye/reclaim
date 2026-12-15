import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { once } from "node:events";
import { createServer } from "node:net";
import {
  mkdtemp,
  mkdir,
  writeFile,
  readFile,
  readdir,
  rm,
  symlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  acquireDataDirectoryOwner,
  ensureNativeOwnerBinary,
} from "../server/data-ownership.mjs";
import { createApp } from "../server/app.mjs";
import { startService } from "../server/index.mjs";

const exec = promisify(execFile);
const repoRoot = fileURLToPath(new URL("../", import.meta.url));

test(
  "refuses second live writer before state load across ports, canonical aliases, and entry points; sequential restart preserves state",
  { skip: process.platform !== "win32" },
  async (t) => {
    const temp = await mkdtemp(path.join(tmpdir(), "reclaim-own-multi-"));
    const parent = path.join(temp, "nested");
    const dataDir = path.join(parent, "data");
    await mkdir(dataDir, { recursive: true });

    let appA;
    let appB;
    appA = await createApp({ dataDir });
    t.after(async () => {
      await appB?.close().catch(() => {});
      await appA?.close().catch(() => {});
      await rm(temp, { recursive: true, force: true });
    });
    await new Promise((resolve) => appA.server.listen(0, "127.0.0.1", resolve));
    const portA = appA.server.address().port;
    const baseA = `http://127.0.0.1:${portA}`;
    const stateA = await fetch(baseA + "/api/state").then((r) => r.json());
    const saveRes = await fetch(baseA + "/api/settings", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Reclaim-Token": stateA.token,
      },
      body: JSON.stringify({ exclusions: ["owner-A-keep"] }),
    });
    assert.equal(saveRes.status, 200);
    const savedBefore = await readFile(path.join(dataDir, "state.json"), "utf8");

    // Same directory via canonical aliases (trailing sep, .. segment, mixed case)
    const aliases = [
      dataDir + path.sep,
      path.join(parent, "other", "..", "DATA"),
      path.join(parent, "Data"),
    ];
    for (const alias of aliases) {
      await assert.rejects(
        () => acquireDataDirectoryOwner(alias),
        (err) => err?.code === "DATA_DIRECTORY_IN_USE",
      );
    }

    // Separate entry point (server/index.mjs) targeting same dataDir on another port refuses before reading state
    const child = spawn(
      process.execPath,
      [path.join(repoRoot, "server/index.mjs")],
      {
        env: { ...process.env, PORT: "0", RECLAIM_DATA_DIR: dataDir },
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      },
    );
    const [code] = await once(child, "exit");
    assert.equal(code, 1);
    assert.equal(
      await readFile(path.join(dataDir, "state.json"), "utf8"),
      savedBefore,
    );

    // Close A, then sequential B starts and preserves A's saved exclusion
    await appA.close();
    appB = await createApp({ dataDir });
    await new Promise((resolve) => appB.server.listen(0, "127.0.0.1", resolve));
    assert.notEqual(appB.server.address().port, portA);
    assert.deepEqual(appB.state.settings.exclusions, ["owner-A-keep"]);
    const stateB = await fetch(
      `http://127.0.0.1:${appB.server.address().port}/api/state`,
    ).then((r) => r.json());
    await fetch(
      `http://127.0.0.1:${appB.server.address().port}/api/settings`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Reclaim-Token": stateB.token,
        },
        body: JSON.stringify({ folderMinBytes: 456 }),
      },
    );
    const finalSaved = JSON.parse(
      await readFile(path.join(dataDir, "state.json"), "utf8"),
    );
    assert.deepEqual(finalSaved.settings.exclusions, ["owner-A-keep"]);
    assert.equal(finalSaved.settings.folderMinBytes, 456);
  },
);

test(
  "independent physical directories run concurrently; symlink/junction targets and unsafe artifacts refuse",
  { skip: process.platform !== "win32" },
  async (t) => {
    const temp = await mkdtemp(path.join(tmpdir(), "reclaim-own-indep-"));
    const dirA = path.join(temp, "dir-a");
    const dirB = path.join(temp, "dir-b");
    const realTarget = path.join(temp, "real-target");
    const junction = path.join(temp, "junction-data");
    await mkdir(realTarget, { recursive: true });
    await symlink(realTarget, junction, "junction");

    const ownerA = await acquireDataDirectoryOwner(dirA);
    const ownerB = await acquireDataDirectoryOwner(dirB);
    t.after(async () => {
      await ownerA.awaitDrain().catch(() => {});
      await ownerA.release().catch(() => {});
      await ownerB.awaitDrain().catch(() => {});
      await ownerB.release().catch(() => {});
      await rm(temp, { recursive: true, force: true });
    });

    assert.notDeepEqual(ownerA.physicalIdentity, ownerB.physicalIdentity);
    await assert.rejects(
      () => acquireDataDirectoryOwner(junction),
      (err) => err?.code === "UNSAFE_DATA_DIRECTORY",
    );
  },
);

test(
  "initialization failure, listen failure, and native adapter failure fail closed and release ownership cleanly",
  { skip: process.platform !== "win32" },
  async (t) => {
    const temp = await mkdtemp(path.join(tmpdir(), "reclaim-own-fail-"));
    const dataDir = path.join(temp, "data");
    t.after(() => rm(temp, { recursive: true, force: true }));

    // Initialization failure (invalid httpTimeouts after owner acquisition) releases lease
    await assert.rejects(() =>
      createApp({ dataDir, httpTimeouts: { unknownTimeout: 100 } }),
    );
    const ownerAfterInitFail = await acquireDataDirectoryOwner(dataDir);
    await ownerAfterInitFail.awaitDrain();
    await ownerAfterInitFail.release();

    // Listen failure (occupied port) closes app and releases lease
    const occupied = createServer();
    await new Promise((resolve) => occupied.listen(0, "127.0.0.1", resolve));
    t.after(() => new Promise((resolve) => occupied.close(resolve)));
    await assert.rejects(() =>
      startService({ port: occupied.address().port, dataDir }),
    );
    const ownerAfterListenFail = await acquireDataDirectoryOwner(dataDir);
    await ownerAfterListenFail.awaitDrain();
    await ownerAfterListenFail.release();

    // Native adapter failure refuses writable startup without fallback
    await assert.rejects(
      () =>
        createApp({
          dataDir,
          leaseAdapter: {
            acquire: async () => {
              throw new Error("Simulated adapter failure");
            },
          },
        }),
      (err) => err?.code === "NATIVE_ADAPTER_FAILURE",
    );
  },
);

test(
  "compiled native cache resides outside dataDir/repo and spawnOwnedChild supports framed stdio + Job containment",
  { skip: process.platform !== "win32" },
  async (t) => {
    const temp = await mkdtemp(path.join(tmpdir(), "reclaim-own-child-"));
    const dataDir = path.join(temp, "data");
    const cacheRoot = path.join(temp, "cache");
    const owner = await acquireDataDirectoryOwner(dataDir, {
      nativeCacheRoot: cacheRoot,
    });
    t.after(async () => {
      await owner.awaitDrain().catch(() => {});
      await owner.release().catch(() => {});
      await rm(temp, { recursive: true, force: true });
    });

    const exePath = await ensureNativeOwnerBinary({ nativeCacheRoot: cacheRoot });
    assert.equal(exePath.startsWith(cacheRoot), true);
    const dataEntries = await readdir(dataDir);
    assert.equal(
      dataEntries.some((name) => name.endsWith(".exe")),
      false,
    );

    const child = await owner.spawnOwnedChild(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        "process.stdin.setEncoding('utf8'); process.stdin.on('data', d => { for (const l of d.split('\\n').filter(Boolean)) { const m = JSON.parse(l); process.stdout.write(JSON.stringify({ echo: m.value }) + '\\n'); if (m.done) process.exit(0); } });",
      ],
    );
    assert.ok(Number.isInteger(child.pid) && child.pid > 0);
    let reply = "";
    child.stdout.on("data", (chunk) => {
      reply += chunk.toString("utf8");
    });
    child.stdin.write(JSON.stringify({ value: "framed-ok", done: true }) + "\n");
    const { code } = await child.exitPromise;
    assert.equal(code, 0);
    assert.equal(JSON.parse(reply.trim()).echo, "framed-ok");
  },
);

test(
  "helper loss retains Node-held kernel handles until admitted work drains, and blocked drain retains lease",
  { skip: process.platform !== "win32" },
  async (t) => {
    const temp = await mkdtemp(path.join(tmpdir(), "reclaim-own-drain-"));
    const dataDir = path.join(temp, "data");
    let owner = await acquireDataDirectoryOwner(dataDir);
    let owner2 = null;
    t.after(async () => {
      await owner2?.awaitDrain().catch(() => {});
      await owner2?.release().catch(() => {});
      await owner?.awaitDrain().catch(() => {});
      await owner?.release().catch(() => {});
      await rm(temp, { recursive: true, force: true });
    });

    // Blocked drain keeps lease held and rejects release
    let releaseBlocked;
    const blockedPromise = new Promise((resolve) => {
      releaseBlocked = resolve;
    });
    const blockedAdmission = owner.admit("blocked-op", "1", () => {}, blockedPromise);
    await assert.rejects(
      () => owner.awaitDrain(150),
      (err) => err?.code === "DRAIN_TIMEOUT",
    );
    assert.throws(
      () => owner.admit("rejected-after-stop", "2", () => {}),
      (err) => err?.code === "ADMISSIONS_STOPPED",
    );
    await assert.rejects(
      () => owner.release(),
      (err) => err?.code === "DRAIN_INCOMPLETE",
    );
    await assert.rejects(
      () => acquireDataDirectoryOwner(dataDir),
      (err) => err?.code === "DATA_DIRECTORY_IN_USE",
    );
    releaseBlocked();
    blockedAdmission.release();
    await owner.awaitDrain(2000);
    await owner.release();
    owner = null;

    // Helper-loss test: kill supervisor helper while an admitted operation is active
    owner2 = await acquireDataDirectoryOwner(dataDir);
    let releaseAdmitted;
    const admittedPromise = new Promise((resolve) => {
      releaseAdmitted = resolve;
    });
    let cancelled = false;
    owner2.admit(
      "admitted-write",
      "state",
      () => {
        cancelled = true;
      },
      admittedPromise,
    );

    const { stdout } = await exec(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "@(Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'windows-data-owner.exe' }) | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress",
      ],
      { windowsHide: true },
    );
    const procs = JSON.parse(stdout || "[]");
    const list = Array.isArray(procs) ? procs : [procs];
    const target = list.find((p) =>
      String(p?.CommandLine || "").toLowerCase().includes(dataDir.toLowerCase()),
    );
    assert.ok(target?.ProcessId, "Expected live supervisor process");
    process.kill(target.ProcessId, "SIGKILL");

    for (let i = 0; i < 40 && !owner2.admissionsStopped; i++) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(owner2.admissionsStopped, true);
    assert.equal(cancelled, true);

    // While admitted operation is still active after helper death, Node still holds kernel handles
    await assert.rejects(
      () => acquireDataDirectoryOwner(dataDir),
      (err) => err?.code === "DATA_DIRECTORY_IN_USE",
    );

    // Complete admitted work, drain, and release via close-handles helper
    releaseAdmitted();
    await owner2.awaitDrain(2000);
    await owner2.release();
    owner2 = null;

    const successor = await acquireDataDirectoryOwner(dataDir);
    await successor.awaitDrain();
    await successor.release();
  },
);

test(
  "node parent death terminates owned child via supervisor Job and releases lease only after child exits",
  { skip: process.platform !== "win32" },
  async (t) => {
    const temp = await mkdtemp(path.join(tmpdir(), "reclaim-own-parent-death-"));
    const dataDir = path.join(temp, "data");
    const pidFile = path.join(temp, "child-pid.txt");
    t.after(() => rm(temp, { recursive: true, force: true }));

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
    let out = "";
    await new Promise((resolve, reject) => {
      parent.stdout.on("data", (d) => {
        out += d.toString();
        if (out.includes("READY")) resolve();
      });
      parent.once("exit", (code) => reject(new Error(`Parent exited early (${code})`)));
    });
    const childPid = Number((await readFile(pidFile, "utf8")).trim());
    assert.ok(childPid > 0);

    // Competing acquisition refused while parent is alive
    await assert.rejects(
      () => acquireDataDirectoryOwner(dataDir),
      (err) => err?.code === "DATA_DIRECTORY_IN_USE",
    );

    // Kill Node parent
    parent.kill("SIGKILL");
    await once(parent, "exit");

    // Poll briefly until supervisor terminates Job and releases lease
    let successor = null;
    for (let i = 0; i < 40; i++) {
      try {
        successor = await acquireDataDirectoryOwner(dataDir);
        break;
      } catch (err) {
        if (err?.code !== "DATA_DIRECTORY_IN_USE") throw err;
        await new Promise((r) => setTimeout(r, 50));
      }
    }
    assert.ok(successor, "Successor should acquire after parent death drain");
    await successor.awaitDrain();
    await successor.release();

    // Owned child must no longer be alive
    assert.throws(() => process.kill(childPid, 0), { code: "ESRCH" });
  },
);
