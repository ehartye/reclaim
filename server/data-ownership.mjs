import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import {
  lstat,
  mkdir,
  open,
  readFile,
  realpath,
  rename,
  rm,
} from "node:fs/promises";

const exec = promisify(execFile);
const csSourceUrl = new URL("./windows-data-owner.cs", import.meta.url);
const cscPath = path.join(
  process.env.WINDIR || "C:\\Windows",
  "Microsoft.NET",
  "Framework64",
  "v4.0.30319",
  "csc.exe",
);

const compilingByKey = new Map();

function ownerError(message, code, status = 500) {
  return Object.assign(new Error(message), { code, status });
}

function samePath(a, b) {
  return process.platform === "win32"
    ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase()
    : path.resolve(a) === path.resolve(b);
}

function isWithin(target, parent) {
  const rel = path.relative(path.resolve(parent), path.resolve(target));
  return (
    rel === "" ||
    (!rel.startsWith(".." + path.sep) && rel !== ".." && !path.isAbsolute(rel))
  );
}

async function verifyNoSymlinkAncestors(targetPath) {
  const resolved = path.resolve(targetPath);
  const root = path.parse(resolved).root;
  const parts = path.relative(root, resolved).split(path.sep).filter(Boolean);
  let current = root;
  let deepestExisting = root;
  for (const part of parts) {
    current = path.join(current, part);
    let st;
    try {
      st = await lstat(current, { bigint: true });
    } catch (error) {
      if (error.code === "ENOENT") break;
      throw error;
    }
    if (st.isSymbolicLink()) {
      throw ownerError(
        "Data directory path cannot traverse a symbolic link or junction.",
        "UNSAFE_DATA_DIRECTORY",
        400,
      );
    }
    deepestExisting = current;
  }
  const real = await realpath(deepestExisting);
  if (!samePath(real, deepestExisting)) {
    throw ownerError(
      "Data directory path resolves through an alias or reparse point.",
      "UNSAFE_DATA_DIRECTORY",
      400,
    );
  }
}

async function verifyArtifactSafe(filePath) {
  let st;
  try {
    st = await lstat(filePath, { bigint: true });
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1n) {
    throw ownerError(
      "Data directory contains an unsafe linked ownership or state artifact.",
      "UNSAFE_DATA_DIRECTORY",
      400,
    );
  }
}

export async function canonicalizeDataDirectory(dataDir) {
  if (
    typeof dataDir !== "string" ||
    !dataDir.trim() ||
    dataDir.includes("\0")
  ) {
    throw ownerError(
      "Choose a valid absolute data directory path.",
      "UNSAFE_DATA_DIRECTORY",
      400,
    );
  }
  if (!path.isAbsolute(dataDir)) {
    throw ownerError(
      "Data directory must be an absolute path.",
      "UNSAFE_DATA_DIRECTORY",
      400,
    );
  }
  const resolved = path.resolve(dataDir);
  if (process.platform === "win32" && !/^[a-z]:[\\/]/i.test(resolved)) {
    throw ownerError(
      "Data directory must be on a local drive.",
      "UNSAFE_DATA_DIRECTORY",
      400,
    );
  }
  await verifyNoSymlinkAncestors(resolved);
  await mkdir(resolved, { recursive: true });
  const st = await lstat(resolved, { bigint: true });
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw ownerError(
      "Data directory must be a regular directory.",
      "UNSAFE_DATA_DIRECTORY",
      400,
    );
  }
  const canonical = await realpath(resolved);
  if (!samePath(canonical, resolved)) {
    throw ownerError(
      "Data directory resolves through an unsafe reparse point.",
      "UNSAFE_DATA_DIRECTORY",
      400,
    );
  }
  for (const name of [
    "owner.lease",
    "state.json",
    "state.previous.json",
    "owner-lifecycle.json",
  ]) {
    await verifyArtifactSafe(path.join(canonical, name));
  }
  return canonical;
}

export async function ensureNativeOwnerBinary({
  nativeCacheRoot,
  forbiddenInsideDir,
} = {}) {
  if (process.platform !== "win32") {
    throw ownerError(
      "Native Windows data-directory ownership is unavailable on this platform.",
      "UNSUPPORTED_PLATFORM",
    );
  }
  const csPath = fileURLToPath(csSourceUrl);
  const sourceBytes = await readFile(csPath);
  const sourceSha256 = createHash("sha256").update(sourceBytes).digest("hex");
  const baseRoot =
    nativeCacheRoot || process.env.LOCALAPPDATA || tmpdir();
  const cacheDir = path.join(
    path.resolve(baseRoot),
    "Reclaim",
    "native-cache",
    sourceSha256.slice(0, 16),
  );
  if (forbiddenInsideDir && isWithin(cacheDir, forbiddenInsideDir)) {
    throw ownerError(
      "Native binary cache must reside outside the owned data directory.",
      "NATIVE_ADAPTER_FAILURE",
    );
  }
  const exePath = path.join(cacheDir, "windows-data-owner.exe");
  const manifestPath = path.join(cacheDir, "manifest.json");

  const hasValidCached = async () => {
    try {
      const [exeStat, manifestRaw] = await Promise.all([
        lstat(exePath),
        readFile(manifestPath, "utf8"),
      ]);
      const manifest = JSON.parse(manifestRaw);
      return (
        exeStat.isFile() &&
        !exeStat.isSymbolicLink() &&
        manifest?.schemaVersion === 1 &&
        manifest?.sourceSha256 === sourceSha256
      );
    } catch {
      return false;
    }
  };

  if (await hasValidCached()) return exePath;

  const lockKey = cacheDir.toLowerCase();
  let pending = compilingByKey.get(lockKey);
  if (pending) return pending;

  pending = (async () => {
    if (await hasValidCached()) return exePath;
    await mkdir(cacheDir, { recursive: true });
    const id = randomUUID();
    const tempExe = path.join(cacheDir, `windows-data-owner.${id}.tmp.exe`);
    const tempManifest = path.join(cacheDir, `manifest.${id}.tmp`);
    try {
      await exec(
        cscPath,
        [
          "/nologo",
          "/target:exe",
          "/platform:x64",
          "/r:System.Web.Extensions.dll",
          `/out:${tempExe}`,
          csPath,
        ],
        { windowsHide: true, timeout: 60000 },
      );
      const manifestBody = JSON.stringify({
        schemaVersion: 1,
        sourceSha256,
        builtAt: new Date().toISOString(),
      });
      const handle = await open(tempManifest, "wx", 0o600);
      try {
        await handle.writeFile(manifestBody, "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      try {
        await rename(tempExe, exePath);
      } catch (err) {
        if (!(await hasValidCached())) throw err;
      }
      try {
        await rename(tempManifest, manifestPath);
      } catch (err) {
        if (!(await hasValidCached())) throw err;
      }
      if (!(await hasValidCached())) {
        throw ownerError(
          "Native ownership binary verification failed after build.",
          "NATIVE_ADAPTER_FAILURE",
        );
      }
      return exePath;
    } catch (error) {
      if (error?.code === "NATIVE_ADAPTER_FAILURE") throw error;
      throw ownerError(
        `Failed to compile native ownership helper: ${error?.message || "unknown error"}`,
        "NATIVE_ADAPTER_FAILURE",
      );
    } finally {
      await rm(tempExe, { force: true }).catch(() => {});
      await rm(tempManifest, { force: true }).catch(() => {});
      compilingByKey.delete(lockKey);
    }
  })();
  compilingByKey.set(lockKey, pending);
  return pending;
}

function createPipeServer(pipePath) {
  let resolveConn, rejectConn;
  let settled = false;
  const socketPromise = new Promise((resolve, reject) => {
    resolveConn = resolve;
    rejectConn = reject;
  });
  const server = net.createServer((socket) => {
    settled = true;
    server.close();
    resolveConn(socket);
  });
  server.maxConnections = 1;
  server.once("error", (err) => {
    if (!settled) {
      settled = true;
      rejectConn(err);
    }
  });
  const listening = new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(pipePath, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const dispose = () => {
    if (!settled) {
      settled = true;
      rejectConn(
        ownerError(
          "Child stdio pipe closed before connection.",
          "CHILD_SPAWN_FAILED",
        ),
      );
    }
    try {
      server.close();
    } catch {}
  };
  return { pipePath, listening, socketPromise, dispose };
}

function normalizeSpawnTarget(command, args = [], options = {}) {
  if (
    command === process.execPath ||
    command.toLowerCase().endsWith(".exe")
  ) {
    return { exe: command, spawnArgs: [...args] };
  }
  return {
    exe: options.execPath || process.execPath,
    spawnArgs: [...(options.execArgv || []), command, ...args],
  };
}

function createOwnedRegistry({
  canonicalDir,
  physicalIdentity,
  spawnChildImpl,
  queryDrainImpl,
  closeLeaseImpl,
  logger,
}) {
  let admissionsStopped = false;
  let released = false;
  let releasingPromise = null;
  const activeOps = new Map();
  const ownedChildren = new Map();

  const stopAdmissions = () => {
    admissionsStopped = true;
  };

  const cancel = () => {
    stopAdmissions();
    for (const op of activeOps.values()) {
      try {
        op.cancelFn?.();
      } catch (err) {
        logger?.error?.("Failed to cancel admitted operation:", err);
      }
    }
    for (const child of ownedChildren.values()) {
      if (!child.exited) {
        try {
          child.kill("SIGTERM");
        } catch {}
      }
    }
  };

  const admit = (kind, resourceId, cancelFn, drainedPromise) => {
    if (admissionsStopped || released) {
      throw ownerError(
        "Data directory owner is closing and cannot admit new work.",
        "ADMISSIONS_STOPPED",
        503,
      );
    }
    const opId = randomUUID();
    let resolveSelf;
    const settledPromise = drainedPromise
      ? Promise.resolve(drainedPromise).catch(() => {})
      : new Promise((resolve) => {
          resolveSelf = resolve;
        });
    const entry = {
      id: opId,
      kind,
      resourceId,
      cancelFn,
      settledPromise,
    };
    activeOps.set(opId, entry);
    void settledPromise.finally(() => {
      activeOps.delete(opId);
    });
    return {
      release() {
        resolveSelf?.();
        activeOps.delete(opId);
      },
    };
  };

  const spawnOwnedChild = async (command, args = [], options = {}) => {
    if (admissionsStopped || released) {
      throw ownerError(
        "Data directory owner is closing and cannot spawn child workers.",
        "ADMISSIONS_STOPPED",
        503,
      );
    }
    const childId = randomUUID();
    const { exe, spawnArgs } = normalizeSpawnTarget(command, args, options);
    const child = await spawnChildImpl({
      childId,
      exe,
      args: spawnArgs,
      cwd: options.cwd || process.cwd(),
      env: options.env ? { ...process.env, ...options.env } : undefined,
    });
    ownedChildren.set(childId, child);
    const cleanup = () => {
      ownedChildren.delete(childId);
    };
    void child.exitPromise.finally(cleanup);
    return child;
  };

  const awaitDrain = async (timeoutMs = 5000) => {
    stopAdmissions();
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      timeoutMs = 5000;
    }
    let timer;
    let drainAborted = false;
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => {
        drainAborted = true;
        reject(
          ownerError(
            "Timed out waiting for active data-directory operations to drain.",
            "DRAIN_TIMEOUT",
            500,
          ),
        );
      }, timeoutMs);
      timer.unref?.();
    });
    try {
      await Promise.race([
        (async () => {
          while (!drainAborted && (activeOps.size > 0 || ownedChildren.size > 0)) {
            const pending = [
              ...[...activeOps.values()].map((op) => op.settledPromise),
              ...[...ownedChildren.values()].map((ch) => ch.exitPromise),
            ];
            await Promise.all(pending);
          }
          if (queryDrainImpl) {
            while (!drainAborted) {
              const status = await queryDrainImpl();
              if (status.allExited && status.activeProcesses === 0) break;
              await new Promise((r) => setTimeout(r, 10));
            }
          }
        })(),
        deadline,
      ]);
    } finally {
      drainAborted = true;
      clearTimeout(timer);
    }
  };

  const release = () => {
    if (released) return Promise.resolve();
    if (releasingPromise) return releasingPromise;
    releasingPromise = (async () => {
      if (activeOps.size > 0 || ownedChildren.size > 0) {
        throw ownerError(
          "Cannot release data-directory ownership while operations remain active.",
          "DRAIN_INCOMPLETE",
          500,
        );
      }
      await closeLeaseImpl();
      released = true;
    })().catch((err) => {
      releasingPromise = null;
      throw err;
    });
    return releasingPromise;
  };

  return {
    dataDir: canonicalDir,
    physicalIdentity,
    get admissionsStopped() {
      return admissionsStopped;
    },
    get released() {
      return released;
    },
    admit,
    spawnOwnedChild,
    stopAdmissions,
    cancel,
    awaitDrain,
    release,
  };
}

export async function isDataDirectoryLeaseHeld(
  dataDir,
  { nativeCacheRoot } = {},
) {
  const canonicalDir = await canonicalizeDataDirectory(dataDir);
  if (process.platform !== "win32") {
    return { exists: false, held: false };
  }
  const exePath = await ensureNativeOwnerBinary({
    nativeCacheRoot,
    forbiddenInsideDir: canonicalDir,
  });
  try {
    const { stdout } = await exec(exePath, ["check-lease", canonicalDir], {
      windowsHide: true,
      timeout: 15000,
    });
    return JSON.parse(stdout.trim());
  } catch (error) {
    if (error?.stdout) {
      try {
        return JSON.parse(String(error.stdout).trim());
      } catch {}
    }
    return { exists: true, held: true, unsafe: true };
  }
}

export async function acquireDataDirectoryOwner(
  dataDir,
  { leaseAdapter, nativeCacheRoot, logger } = {},
) {
  const canonicalDir = await canonicalizeDataDirectory(dataDir);

  if (leaseAdapter) {
    let adapterResult;
    try {
      adapterResult = await leaseAdapter.acquire(canonicalDir);
    } catch (error) {
      if (error?.code) throw error;
      throw ownerError(
        error?.message || "Lease adapter acquisition failed.",
        "NATIVE_ADAPTER_FAILURE",
      );
    }
    if (!adapterResult || typeof adapterResult.release !== "function") {
      throw ownerError(
        "Invalid lease adapter result.",
        "NATIVE_ADAPTER_FAILURE",
      );
    }
    let ownerRef;
    ownerRef = createOwnedRegistry({
      canonicalDir,
      physicalIdentity: adapterResult.physicalIdentity || {
        volume: "adapter",
        fileId: canonicalDir,
      },
      spawnChildImpl: async ({ childId, exe, args, cwd, env }) => {
        if (leaseAdapter.spawnOwnedChild) {
          return leaseAdapter.spawnOwnedChild({ childId, exe, args, cwd, env });
        }
        const child = spawn(exe, args, {
          cwd,
          env,
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
        });
        const emitter = new EventEmitter();
        let exited = false;
        const exitPromise = new Promise((resolve) => {
          child.once("exit", (code, signal) => {
            exited = true;
            emitter.emit("exit", code, signal);
            resolve({ code, signal });
          });
          child.once("error", (err) => {
            exited = true;
            emitter.emit("error", err);
            resolve({ code: 1, signal: null });
          });
        });
        return Object.assign(emitter, {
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
            return child.kill(sig);
          },
        });
      },
      queryDrainImpl: leaseAdapter.queryDrain,
      closeLeaseImpl: () => adapterResult.release(),
      logger,
    });
    if (typeof leaseAdapter.onUnexpectedLoss === "function") {
      leaseAdapter.onUnexpectedLoss(() => {
        ownerRef.cancel();
      });
    }
    return ownerRef;
  }

  const exePath = await ensureNativeOwnerBinary({
    nativeCacheRoot,
    forbiddenInsideDir: canonicalDir,
  });

  const supervisor = spawn(
    exePath,
    ["supervisor", String(process.pid), canonicalDir],
    {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    },
  );
  // Keep child supervisor stdio from holding the event loop open only while active.
  let stdoutBuffer = "";
  let stderrBuffer = "";
  const pendingCommands = new Map();
  const childWrappers = new Map();
  const earlyChildExits = new Map();
  let acquiredInfo = null;
  let supervisorExited = false;
  let supervisorExitPromiseResolve;
  const supervisorExitPromise = new Promise((resolve) => {
    supervisorExitPromiseResolve = resolve;
  });

  let ownerRef = null;
  let closingNormally = false;

  const rejectAllPending = (err) => {
    for (const [id, entry] of pendingCommands) {
      pendingCommands.delete(id);
      entry.reject(err);
    }
  };

  let resolveAcquired, rejectAcquired;
  const acquiredPromise = new Promise((resolve, reject) => {
    resolveAcquired = resolve;
    rejectAcquired = reject;
  });

  const handleLine = (line) => {
    if (!line.trim()) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg.type === "acquired" && !acquiredInfo) {
      acquiredInfo = msg;
      resolveAcquired(msg);
      return;
    }
    if (msg.type === "error" && !acquiredInfo) {
      rejectAcquired(
        ownerError(
          msg.message || "Could not acquire data directory ownership.",
          msg.code || "NATIVE_ADAPTER_FAILURE",
          msg.code === "DATA_DIRECTORY_IN_USE" ? 409 : 500,
        ),
      );
      return;
    }
    if (msg.type === "response" && msg.id) {
      const pending = pendingCommands.get(msg.id);
      if (pending) {
        pendingCommands.delete(msg.id);
        if (msg.ok) pending.resolve(msg);
        else {
          pending.reject(
            ownerError(
              msg.error || "Supervisor command failed.",
              msg.code || "NATIVE_ADAPTER_FAILURE",
            ),
          );
        }
      }
      return;
    }
    if (msg.type === "child-exited" && msg.childId) {
      const wrapper = childWrappers.get(msg.childId);
      if (wrapper) {
        wrapper._markExited(msg.exitCode ?? 0);
      } else {
        earlyChildExits.set(msg.childId, msg.exitCode ?? 0);
      }
    }
  };

  supervisor.stdout.on("data", (chunk) => {
    stdoutBuffer += chunk.toString("utf8");
    let nl;
    while ((nl = stdoutBuffer.indexOf("\n")) >= 0) {
      const line = stdoutBuffer.slice(0, nl).replace(/\r$/, "");
      stdoutBuffer = stdoutBuffer.slice(nl + 1);
      handleLine(line);
    }
  });
  supervisor.stderr.on("data", (chunk) => {
    if (stderrBuffer.length < 4096) {
      stderrBuffer += chunk.toString("utf8").slice(0, 4096 - stderrBuffer.length);
    }
  });
  supervisor.stdin.on("error", () => {});

  supervisor.once("error", (err) => {
    supervisorExited = true;
    supervisorExitPromiseResolve();
    const wrapped = ownerError(
      err?.message || "Native ownership supervisor failed.",
      "NATIVE_ADAPTER_FAILURE",
    );
    if (!acquiredInfo) rejectAcquired(wrapped);
    rejectAllPending(wrapped);
    if (ownerRef && !closingNormally) {
      ownerRef.cancel();
      for (const wrapper of childWrappers.values()) {
        wrapper._markSupervisorLost();
      }
    }
  });

  supervisor.once("exit", (code) => {
    supervisorExited = true;
    supervisorExitPromiseResolve();
    const err = ownerError(
      `Ownership supervisor exited (${code ?? "signal"}).`,
      "SUPERVISOR_EXITED",
    );
    if (!acquiredInfo) {
      rejectAcquired(
        ownerError(
          stderrBuffer.trim() || "Could not acquire data directory ownership.",
          code === 10 ? "DATA_DIRECTORY_IN_USE" : "NATIVE_ADAPTER_FAILURE",
          code === 10 ? 409 : 500,
        ),
      );
    }
    rejectAllPending(err);
    if (ownerRef && !closingNormally) {
      ownerRef.cancel();
      for (const wrapper of childWrappers.values()) {
        wrapper._markSupervisorLost();
      }
    }
  });

  const info = await acquiredPromise;

  const sendCommand = (payload) => {
    if (supervisorExited) {
      return Promise.reject(
        ownerError("Ownership supervisor has exited.", "SUPERVISOR_EXITED"),
      );
    }
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      pendingCommands.set(id, { resolve, reject });
      try {
        supervisor.stdin.write(JSON.stringify({ id, ...payload }) + "\n");
      } catch (err) {
        pendingCommands.delete(id);
        reject(err);
      }
    });
  };

  ownerRef = createOwnedRegistry({
    canonicalDir,
    physicalIdentity: info.physicalIdentity,
    spawnChildImpl: async ({ childId, exe, args, cwd, env }) => {
      const prefix = `\\\\.\\pipe\\reclaim-child-${process.pid}-${childId}`;
      const inSrv = createPipeServer(`${prefix}-in`);
      const outSrv = createPipeServer(`${prefix}-out`);
      const errSrv = createPipeServer(`${prefix}-err`);
      let stdinSock = null;
      let stdoutSock = null;
      let stderrSock = null;
      try {
        await Promise.all([inSrv.listening, outSrv.listening, errSrv.listening]);
        const spawnPromise = sendCommand({
          cmd: "spawn-child",
          childId,
          exe,
          args,
          cwd,
          env,
          stdinPipe: inSrv.pipePath,
          stdoutPipe: outSrv.pipePath,
          stderrPipe: errSrv.pipePath,
        });
        const sockInP = inSrv.socketPromise.then((sock) => {
          stdinSock = sock;
          return sock;
        });
        const sockOutP = outSrv.socketPromise.then((sock) => {
          stdoutSock = sock;
          return sock;
        });
        const sockErrP = errSrv.socketPromise.then((sock) => {
          stderrSock = sock;
          return sock;
        });
        sockInP.catch(() => {});
        sockOutP.catch(() => {});
        sockErrP.catch(() => {});
        const [spawnRes] = await Promise.all([
          spawnPromise,
          sockInP,
          sockOutP,
          sockErrP,
        ]);

        const emitter = new EventEmitter();
        let exited = false;
        let exitCode = null;
        let resolveExit;
        const processExitPromise = new Promise((resolve) => {
          resolveExit = resolve;
        });
        const stdoutClosed = new Promise((resolve) =>
          stdoutSock.once("close", resolve),
        );
        const stderrClosed = new Promise((resolve) =>
          stderrSock.once("close", resolve),
        );
        const exitPromise = Promise.all([
          processExitPromise,
          stdoutClosed,
          stderrClosed,
        ]).then(() => {
          childWrappers.delete(childId);
          earlyChildExits.delete(childId);
          return { code: exitCode, signal: null };
        });

        stdinSock.on("error", () => {});
        stdoutSock.on("error", () => {});
        stderrSock.on("error", () => {});

        const wrapper = Object.assign(emitter, {
          pid: spawnRes.pid,
          creation: spawnRes.creation,
          stdin: stdinSock,
          stdout: stdoutSock,
          stderr: stderrSock,
          get exited() {
            return exited;
          },
          exitPromise,
          kill() {
            if (exited || supervisorExited) return false;
            void sendCommand({ cmd: "kill-child", childId }).catch(() => {});
            return true;
          },
          _markExited(code) {
            if (exited) return;
            exited = true;
            exitCode = code;
            try {
              stdinSock.destroy();
            } catch {}
            resolveExit();
            emitter.emit("exit", code, null);
          },
          _markSupervisorLost() {
            if (exited) return;
            exited = true;
            exitCode = 1;
            try {
              stdinSock.destroy();
            } catch {}
            resolveExit();
            emitter.emit("exit", 1, null);
          },
        });
        childWrappers.set(childId, wrapper);
        if (earlyChildExits.has(childId)) {
          const earlyCode = earlyChildExits.get(childId);
          earlyChildExits.delete(childId);
          wrapper._markExited(earlyCode);
        } else if (supervisorExited && !closingNormally) {
          wrapper._markSupervisorLost();
        }
        return wrapper;
      } catch (error) {
        earlyChildExits.delete(childId);
        try {
          stdinSock?.destroy();
        } catch {}
        try {
          stdoutSock?.destroy();
        } catch {}
        try {
          stderrSock?.destroy();
        } catch {}
        inSrv.dispose();
        outSrv.dispose();
        errSrv.dispose();
        throw error;
      }
    },
    queryDrainImpl: async () => {
      if (supervisorExited) {
        return { allExited: true, activeProcesses: 0 };
      }
      const res = await sendCommand({ cmd: "drain-status" });
      return {
        allExited: Boolean(res.allExited),
        activeProcesses: Number(res.activeProcesses ?? 0),
      };
    },
    closeLeaseImpl: async () => {
      closingNormally = true;
      if (!supervisorExited) {
        await sendCommand({ cmd: "close" });
        try {
          supervisor.stdin.end();
        } catch {}
        await supervisorExitPromise;
      } else {
        // Supervisor died earlier: Node retained kernel handles throughout drain; now release them explicitly.
        await exec(
          exePath,
          [
            "close-handles",
            String(info.parentPid),
            String(info.parentCreation),
            String(info.nodeLeaseHandle),
            String(info.nodeDirHandle),
          ],
          { windowsHide: true, timeout: 15000 },
        );
      }
    },
    logger,
  });

  return ownerRef;
}
