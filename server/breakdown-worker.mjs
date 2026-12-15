import { spawn } from "node:child_process";
import { open, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildSpaceBreakdown,
  isPathWithin,
  pathKey,
  selectTopNonOverlappingDirectories,
  writeSpaceBreakdown,
} from "./space-breakdown.mjs";

export const STREAM_THRESHOLD_BYTES = 32 * 1024 * 1024;
export const STREAM_CHUNK_BYTES = 1024 * 1024;
export const STREAM_MAX_CANDIDATES = 500;

const SMALL_KEYS = new Set([
  "id",
  "root",
  "status",
  "startedAt",
  "completedAt",
  "totalBytes",
  "fileCount",
  "directoryCount",
  "folderSizing",
  "options",
  "notices",
  "disk",
]);

const STATE_INIT = 0;
const STATE_TOP_KEY_OR_END = 1;
const STATE_TOP_KEY_STRING = 2;
const STATE_TOP_COLON = 3;
const STATE_TOP_VALUE_START = 4;
const STATE_CAPTURE_VALUE = 5;
const STATE_SKIP_VALUE = 6;
const STATE_TOP_COMMA_OR_END = 7;
const STATE_DIRS_ITEM_OR_END = 8;
const STATE_DIRS_OBJ = 9;
const STATE_DIRS_COMMA_OR_END = 10;
const STATE_DONE = 11;

function isWhitespace(code) {
  return code === 32 || code === 9 || code === 10 || code === 13;
}

function workerError(code, message) {
  return Object.assign(new Error(message), {
    code,
    status: code === "NOT_FOUND" ? 404 : code === "BREAKDOWN_FAILED" ? 500 : 400,
  });
}

function createCandidateCollector(maxCandidates = STREAM_MAX_CANDIDATES) {
  let root = null;
  let rootKey = null;
  let caseInsensitive = process.platform === "win32";
  let candidates = [];
  let minBytes = 0;
  let potentialRoot = null;

  const isBetterDuplicate = (incoming, existing) =>
    incoming.bytes > existing.bytes ||
    (incoming.bytes === existing.bytes &&
      Boolean(incoming.complete) &&
      !existing.complete);

  const compareRankAsc = (a, b) => {
    if (a.bytes !== b.bytes) return a.bytes - b.bytes;
    if (a._key.length !== b._key.length) return b._key.length - a._key.length;
    return b.path.localeCompare(a.path);
  };

  const recomputeMin = () => {
    if (candidates.length < maxCandidates) {
      minBytes = 0;
      return;
    }
    let min = candidates[0].bytes;
    for (let i = 1; i < candidates.length; i++) {
      if (candidates[i].bytes < min) min = candidates[i].bytes;
    }
    minBytes = min;
  };

  const insertIntoCandidates = (entry) => {
    if (candidates.length >= maxCandidates && entry.bytes < minBytes) {
      return;
    }
    const entryKey = entry._key;
    for (let i = 0; i < candidates.length; i++) {
      const existing = candidates[i];
      if (existing._key === entryKey) {
        if (isBetterDuplicate(entry, existing)) {
          candidates[i] = entry;
          recomputeMin();
        }
        return;
      }
      if (isPathWithin(entry.path, existing.path, caseInsensitive)) {
        return;
      }
    }
    let write = 0;
    for (let i = 0; i < candidates.length; i++) {
      if (!isPathWithin(candidates[i].path, entry.path, caseInsensitive)) {
        candidates[write++] = candidates[i];
      }
    }
    candidates.length = write;
    candidates.push(entry);
    if (candidates.length > maxCandidates) {
      let worstIdx = 0;
      for (let i = 1; i < candidates.length; i++) {
        if (compareRankAsc(candidates[i], candidates[worstIdx]) < 0) {
          worstIdx = i;
        }
      }
      candidates.splice(worstIdx, 1);
    }
    recomputeMin();
  };

  const setRoot = (scanRoot) => {
    if (typeof scanRoot !== "string" || !scanRoot) return;
    root = scanRoot;
    caseInsensitive =
      process.platform === "win32" || /^[a-z]:/i.test(scanRoot);
    rootKey = pathKey(scanRoot, caseInsensitive);
    candidates = candidates.filter(
      (c) => c._key !== rootKey && isPathWithin(c.path, root, caseInsensitive),
    );
    if (potentialRoot) {
      const pKey = pathKey(potentialRoot.path, caseInsensitive);
      if (
        pKey !== rootKey &&
        isPathWithin(potentialRoot.path, root, caseInsensitive)
      ) {
        insertIntoCandidates({ ...potentialRoot, _key: pKey });
      }
      potentialRoot = null;
    }
    recomputeMin();
  };

  const add = (raw) => {
    if (!raw || typeof raw.path !== "string") return;
    if (!Number.isSafeInteger(raw.bytes) || raw.bytes <= 0) return;
    const entryCase =
      root !== null
        ? caseInsensitive
        : process.platform === "win32" || /^[a-z]:/i.test(raw.path);
    const key = pathKey(raw.path, entryCase);
    if (!key) return;

    const entry = {
      path: raw.path,
      bytes: raw.bytes,
      fileCount:
        typeof raw.fileCount === "number" &&
        Number.isSafeInteger(raw.fileCount) &&
        raw.fileCount >= 0
          ? raw.fileCount
          : 0,
      complete: Boolean(raw.complete),
      estimated: Boolean(raw.estimated),
      measuredAt: typeof raw.measuredAt === "string" ? raw.measuredAt : undefined,
      _key: key,
    };

    if (root !== null) {
      if (key === rootKey || !isPathWithin(entry.path, root, caseInsensitive)) {
        return;
      }
      insertIntoCandidates(entry);
      return;
    }

    if (!potentialRoot && candidates.length === 0) {
      potentialRoot = entry;
      return;
    }
    if (potentialRoot) {
      const pKey = potentialRoot._key;
      if (key === pKey) {
        if (isBetterDuplicate(entry, potentialRoot)) potentialRoot = entry;
        return;
      }
      if (isPathWithin(entry.path, potentialRoot.path, entryCase)) {
        insertIntoCandidates(entry);
        return;
      }
      if (isPathWithin(potentialRoot.path, entry.path, entryCase)) {
        const prev = potentialRoot;
        potentialRoot = entry;
        insertIntoCandidates(prev);
        return;
      }
      const prev = potentialRoot;
      potentialRoot = null;
      insertIntoCandidates(prev);
      insertIntoCandidates(entry);
      return;
    }

    const ancestorOfAll =
      candidates.length > 0 &&
      candidates.every((c) => isPathWithin(c.path, entry.path, entryCase));
    if (ancestorOfAll) {
      potentialRoot = entry;
      return;
    }
    insertIntoCandidates(entry);
  };

  const finalize = (scanRoot) => {
    if (root === null && scanRoot) setRoot(scanRoot);
    return candidates;
  };

  return { setRoot, add, finalize };
}

export async function streamParseScanReport(
  filePath,
  {
    chunkBytes = STREAM_CHUNK_BYTES,
    maxCandidates = STREAM_MAX_CANDIDATES,
  } = {},
) {
  let handle;
  try {
    handle = await open(filePath, "r");
  } catch (error) {
    if (error?.code === "ENOENT") {
      throw workerError("NOT_FOUND", "Saved report is unavailable.");
    }
    throw error;
  }

  const report = {};
  let sawDirectories = false;
  const collector = createCandidateCollector(maxCandidates);

  let state = STATE_INIT;
  let currentKey = "";
  let keyChunks = null;
  let keySliceStart = 0;
  let keyEscaped = false;

  let valMode = "primitive";
  let valInString = false;
  let valEscaped = false;
  let valDepth = 0;

  let capChunks = null;
  let capSliceStart = 0;
  let capChars = 0;
  let capLimit = 0;
  let capOverflow = false;

  let dirChunks = null;
  let dirSliceStart = 0;
  let dirInString = false;
  let dirEscaped = false;
  let dirDepth = 0;
  let dirChars = 0;
  const DIR_MAX_CHARS = 512 * 1024;

  const commitCapturedValue = (jsonText) => {
    const parsed = JSON.parse(jsonText);
    report[currentKey] = parsed;
    if (currentKey === "root" && typeof parsed === "string") {
      collector.setRoot(parsed);
    }
  };

  const processChunkText = (text) => {
    if (!text) return;
    if (state === STATE_TOP_KEY_STRING) keySliceStart = 0;
    else if (state === STATE_CAPTURE_VALUE) capSliceStart = 0;
    else if (state === STATE_DIRS_OBJ) dirSliceStart = 0;

    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      switch (state) {
        case STATE_INIT: {
          if (isWhitespace(code)) continue;
          if (code === 123) {
            state = STATE_TOP_KEY_OR_END;
            continue;
          }
          throw new SyntaxError("Expected top-level JSON object.");
        }
        case STATE_TOP_KEY_OR_END: {
          if (isWhitespace(code)) continue;
          if (code === 125) {
            state = STATE_DONE;
            continue;
          }
          if (code === 34) {
            keyChunks = [];
            keySliceStart = i + 1;
            keyEscaped = false;
            state = STATE_TOP_KEY_STRING;
            continue;
          }
          throw new SyntaxError("Expected object key.");
        }
        case STATE_TOP_KEY_STRING: {
          if (keyEscaped) {
            keyEscaped = false;
            continue;
          }
          if (code === 92) {
            keyEscaped = true;
            continue;
          }
          if (code === 34) {
            keyChunks.push(text.slice(keySliceStart, i));
            currentKey = JSON.parse('"' + keyChunks.join("") + '"');
            keyChunks = null;
            state = STATE_TOP_COLON;
          }
          continue;
        }
        case STATE_TOP_COLON: {
          if (isWhitespace(code)) continue;
          if (code === 58) {
            state = STATE_TOP_VALUE_START;
            continue;
          }
          throw new SyntaxError("Expected ':' after object key.");
        }
        case STATE_TOP_VALUE_START: {
          if (isWhitespace(code)) continue;
          if (currentKey === "directories" && code === 91) {
            sawDirectories = true;
            state = STATE_DIRS_ITEM_OR_END;
            continue;
          }
          const capture = SMALL_KEYS.has(currentKey);
          if (code === 34) {
            valMode = "string";
            valInString = true;
            valEscaped = false;
            valDepth = 0;
          } else if (code === 123 || code === 91) {
            valMode = "compound";
            valInString = false;
            valEscaped = false;
            valDepth = 1;
          } else {
            valMode = "primitive";
            valInString = false;
            valEscaped = false;
            valDepth = 0;
          }
          if (capture) {
            capChunks = [];
            capSliceStart = i;
            capChars = 0;
            capLimit = currentKey === "notices" ? 512 * 1024 : 2 * 1024 * 1024;
            capOverflow = false;
            state = STATE_CAPTURE_VALUE;
          } else {
            state = STATE_SKIP_VALUE;
          }
          continue;
        }
        case STATE_CAPTURE_VALUE: {
          if (valMode === "string") {
            if (valEscaped) {
              valEscaped = false;
              continue;
            }
            if (code === 92) {
              valEscaped = true;
              continue;
            }
            if (code === 34) {
              if (!capOverflow) {
                const seg = text.slice(capSliceStart, i + 1);
                capChars += seg.length;
                if (capChars <= capLimit) {
                  capChunks.push(seg);
                  commitCapturedValue(capChunks.join(""));
                } else if (currentKey === "notices") {
                  report.notices = [];
                } else {
                  throw new SyntaxError("Metadata field exceeds size limit.");
                }
              }
              capChunks = null;
              state = STATE_TOP_COMMA_OR_END;
            }
            continue;
          }
          if (valMode === "compound") {
            if (valInString) {
              if (valEscaped) valEscaped = false;
              else if (code === 92) valEscaped = true;
              else if (code === 34) valInString = false;
              continue;
            }
            if (code === 34) {
              valInString = true;
              continue;
            }
            if (code === 123 || code === 91) {
              valDepth++;
              continue;
            }
            if (code === 125 || code === 93) {
              valDepth--;
              if (valDepth === 0) {
                if (!capOverflow) {
                  const seg = text.slice(capSliceStart, i + 1);
                  capChars += seg.length;
                  if (capChars <= capLimit) {
                    capChunks.push(seg);
                    commitCapturedValue(capChunks.join(""));
                  } else if (currentKey === "notices") {
                    report.notices = [];
                  } else {
                    throw new SyntaxError("Metadata field exceeds size limit.");
                  }
                }
                capChunks = null;
                state = STATE_TOP_COMMA_OR_END;
              }
            }
            continue;
          }
          // primitive
          if (isWhitespace(code) || code === 44 || code === 125) {
            if (!capOverflow) {
              const seg = text.slice(capSliceStart, i);
              capChars += seg.length;
              if (capChars <= capLimit) {
                capChunks.push(seg);
                commitCapturedValue(capChunks.join(""));
              }
            }
            capChunks = null;
            if (code === 44) state = STATE_TOP_KEY_OR_END;
            else if (code === 125) state = STATE_DONE;
            else state = STATE_TOP_COMMA_OR_END;
          }
          continue;
        }
        case STATE_SKIP_VALUE: {
          if (valMode === "string") {
            if (valEscaped) valEscaped = false;
            else if (code === 92) valEscaped = true;
            else if (code === 34) state = STATE_TOP_COMMA_OR_END;
            continue;
          }
          if (valMode === "compound") {
            if (valInString) {
              if (valEscaped) valEscaped = false;
              else if (code === 92) valEscaped = true;
              else if (code === 34) valInString = false;
              continue;
            }
            if (code === 34) valInString = true;
            else if (code === 123 || code === 91) valDepth++;
            else if (code === 125 || code === 93) {
              valDepth--;
              if (valDepth === 0) state = STATE_TOP_COMMA_OR_END;
            }
            continue;
          }
          // primitive
          if (isWhitespace(code)) state = STATE_TOP_COMMA_OR_END;
          else if (code === 44) state = STATE_TOP_KEY_OR_END;
          else if (code === 125) state = STATE_DONE;
          continue;
        }
        case STATE_TOP_COMMA_OR_END: {
          if (isWhitespace(code)) continue;
          if (code === 44) {
            state = STATE_TOP_KEY_OR_END;
            continue;
          }
          if (code === 125) {
            state = STATE_DONE;
            continue;
          }
          throw new SyntaxError("Expected ',' or '}' in top-level object.");
        }
        case STATE_DIRS_ITEM_OR_END: {
          if (isWhitespace(code)) continue;
          if (code === 93) {
            state = STATE_TOP_COMMA_OR_END;
            continue;
          }
          if (code === 123) {
            dirChunks = [];
            dirSliceStart = i;
            dirInString = false;
            dirEscaped = false;
            dirDepth = 1;
            dirChars = 0;
            state = STATE_DIRS_OBJ;
            continue;
          }
          throw new SyntaxError("Expected '{' or ']' in directories array.");
        }
        case STATE_DIRS_OBJ: {
          if (dirInString) {
            if (dirEscaped) dirEscaped = false;
            else if (code === 92) dirEscaped = true;
            else if (code === 34) dirInString = false;
            continue;
          }
          if (code === 34) {
            dirInString = true;
            continue;
          }
          if (code === 123 || code === 91) {
            dirDepth++;
            continue;
          }
          if (code === 125 || code === 93) {
            dirDepth--;
            if (dirDepth === 0) {
              const seg = text.slice(dirSliceStart, i + 1);
              dirChars += seg.length;
              if (dirChars > DIR_MAX_CHARS) {
                throw new SyntaxError("Directory entry exceeds size limit.");
              }
              dirChunks.push(seg);
              const dirObj = JSON.parse(dirChunks.join(""));
              dirChunks = null;
              collector.add(dirObj);
              state = STATE_DIRS_COMMA_OR_END;
            }
          }
          continue;
        }
        case STATE_DIRS_COMMA_OR_END: {
          if (isWhitespace(code)) continue;
          if (code === 44) {
            state = STATE_DIRS_ITEM_OR_END;
            continue;
          }
          if (code === 93) {
            state = STATE_TOP_COMMA_OR_END;
            continue;
          }
          throw new SyntaxError("Expected ',' or ']' in directories array.");
        }
        case STATE_DONE: {
          if (isWhitespace(code)) continue;
          throw new SyntaxError("Unexpected trailing data after JSON object.");
        }
      }
    }

    if (state === STATE_TOP_KEY_STRING) {
      keyChunks.push(text.slice(keySliceStart));
    } else if (state === STATE_CAPTURE_VALUE && !capOverflow) {
      const seg = text.slice(capSliceStart);
      capChars += seg.length;
      if (capChars <= capLimit) {
        capChunks.push(seg);
      } else if (currentKey === "notices") {
        capOverflow = true;
        capChunks = [];
        report.notices = [];
      } else {
        throw new SyntaxError("Metadata field exceeds size limit.");
      }
    } else if (state === STATE_DIRS_OBJ) {
      const seg = text.slice(dirSliceStart);
      dirChars += seg.length;
      if (dirChars > DIR_MAX_CHARS) {
        throw new SyntaxError("Directory entry exceeds size limit.");
      }
      dirChunks.push(seg);
    }
  };

  try {
    const buffer = Buffer.allocUnsafe(chunkBytes);
    const decoder = new TextDecoder("utf-8", { fatal: true });
    while (true) {
      const { bytesRead } = await handle.read(buffer, 0, chunkBytes, null);
      if (!bytesRead) break;
      processChunkText(
        decoder.decode(buffer.subarray(0, bytesRead), { stream: true }),
      );
    }
    const tail = decoder.decode();
    if (tail) processChunkText(tail);
    if (state !== STATE_DONE) {
      throw new SyntaxError("Unexpected end of JSON input.");
    }
  } catch (error) {
    if (error?.code === "NOT_FOUND") throw error;
    throw workerError(
      "UNREADABLE_REPORT",
      error?.message || "Saved report is unreadable.",
    );
  } finally {
    await handle.close();
  }

  const candidates = collector.finalize(report.root);
  return { report, sawDirectories, candidates };
}

export async function generateSpaceBreakdownFromFile({
  dataDir,
  scanId,
  filePath,
  streamThresholdBytes = STREAM_THRESHOLD_BYTES,
  chunkBytes = STREAM_CHUNK_BYTES,
  maxCandidates = STREAM_MAX_CANDIDATES,
} = {}) {
  const reportFile = filePath || path.join(dataDir, `${scanId}.json`);
  let fileStat;
  try {
    fileStat = await stat(reportFile);
  } catch (error) {
    if (error?.code === "ENOENT") {
      throw workerError(
        "NOT_FOUND",
        "Saved report is unavailable. Choose another scan or start a new scan.",
      );
    }
    throw workerError(
      "BREAKDOWN_FAILED",
      error?.message || "Could not read saved report.",
    );
  }

  let report;
  let preselectedTopDirectories;

  if (fileStat.size <= streamThresholdBytes) {
    let raw;
    try {
      raw = await readFile(reportFile, "utf8");
    } catch (error) {
      if (error?.code === "ENOENT") {
        throw workerError(
          "NOT_FOUND",
          "Saved report is unavailable. Choose another scan or start a new scan.",
        );
      }
      throw workerError(
        "UNREADABLE_REPORT",
        error?.message || "Saved report is unreadable.",
      );
    }
    try {
      report = JSON.parse(raw);
    } catch {
      throw workerError(
        "UNREADABLE_REPORT",
        "Saved report is unreadable. Start a new folder scan.",
      );
    }
    if (
      !report ||
      typeof report !== "object" ||
      Array.isArray(report) ||
      report.folderSizing?.accountingVersion !== 2 ||
      report.options?.operation !== "folder-sizes" ||
      !Array.isArray(report.directories) ||
      typeof report.root !== "string" ||
      !report.root ||
      !Number.isSafeInteger(report.totalBytes) ||
      report.totalBytes < 0
    ) {
      throw workerError(
        "UNSUPPORTED_REPORT",
        "This report format is unsupported. Start a new folder scan.",
      );
    }
  } else {
    const streamed = await streamParseScanReport(reportFile, {
      chunkBytes,
      maxCandidates,
    });
    report = streamed.report;
    if (
      !report ||
      report.folderSizing?.accountingVersion !== 2 ||
      report.options?.operation !== "folder-sizes" ||
      !streamed.sawDirectories ||
      typeof report.root !== "string" ||
      !report.root ||
      !Number.isSafeInteger(report.totalBytes) ||
      report.totalBytes < 0
    ) {
      throw workerError(
        "UNSUPPORTED_REPORT",
        "This report format is unsupported. Start a new folder scan.",
      );
    }
    const fallbackMeasuredAt =
      (typeof report.completedAt === "string" && report.completedAt) ||
      (typeof report.startedAt === "string" && report.startedAt) ||
      new Date().toISOString();
    preselectedTopDirectories = selectTopNonOverlappingDirectories(
      streamed.candidates,
      report.root,
      { fallbackMeasuredAt },
    );
    report.directories = [];
  }

  const effectiveId = scanId || report.id;
  const breakdown = await buildSpaceBreakdown(
    { ...report, id: effectiveId },
    {
      mode: "backfill",
      ...(preselectedTopDirectories ? { preselectedTopDirectories } : {}),
    },
  );

  if (dataDir) {
    return await writeSpaceBreakdown(dataDir, breakdown);
  }
  return breakdown;
}

const BREAKDOWN_WORKER_PATH = fileURLToPath(
  new URL("./breakdown-worker.mjs", import.meta.url),
);
const WORKER_OLD_SPACE_ARG = "--max-old-space-size=160";

/**
 * Starts an isolated breakdown child worker process.
 * Framed NDJSON on stdin/stdout:
 *   request -> { dataDir, scanId, filePath?, streamThresholdBytes? }
 *   response -> { type: "done", breakdown } | { type: "error", code, error }
 * Returns { promise, terminate } so closeApp() can terminate and await workers cleanly.
 */
export function startBreakdownWorker({
  dataDir,
  scanId,
  filePath,
  streamThresholdBytes,
  owner,
}) {
  let terminated = false;
  let activeChild = null;
  let settleReject = null;
  let runPromise = Promise.resolve();

  const spawnChild = async () => {
    if (owner?.spawnOwnedChild) {
      return await owner.spawnOwnedChild(BREAKDOWN_WORKER_PATH, ["--worker"], {
        execArgv: [WORKER_OLD_SPACE_ARG],
      });
    }
    const child = spawn(
      process.execPath,
      [WORKER_OLD_SPACE_ARG, BREAKDOWN_WORKER_PATH, "--worker"],
      {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      },
    );
    let exited = false;
    const exitPromise = new Promise((resolve) => {
      child.once("exit", (code, signal) => {
        exited = true;
        resolve({ code, signal });
      });
      child.once("error", () => {
        exited = true;
        resolve({ code: 1, signal: null });
      });
    });
    return {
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
        try {
          return child.kill(sig);
        } catch {
          return false;
        }
      },
    };
  };

  const promise = new Promise((resolve, reject) => {
    let settled = false;
    settleReject = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    const settleResolve = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };

    runPromise = (async () => {
      let child;
      try {
        child = await spawnChild();
        activeChild = child;
      } catch (error) {
        settleReject(
          workerError(
            terminated ? "ABORTED" : error?.code || "BREAKDOWN_FAILED",
            terminated
              ? "Space breakdown worker terminated."
              : error?.message || "Space breakdown worker failed to start.",
          ),
        );
        return;
      }

      if (terminated) {
        try {
          child.stdin?.write?.(JSON.stringify({ type: "abort" }) + "\n");
        } catch {}
        try {
          child.kill("SIGTERM");
        } catch {}
        await child.exitPromise.catch(() => {});
        settleReject(
          workerError("ABORTED", "Space breakdown worker terminated."),
        );
        return;
      }

      let stdoutBuf = "";
      let stderrBuf = "";
      child.stdout.on("data", (chunk) => {
        stdoutBuf += chunk.toString("utf8");
        let nl;
        while ((nl = stdoutBuf.indexOf("\n")) >= 0) {
          const line = stdoutBuf.slice(0, nl).replace(/\r$/, "");
          stdoutBuf = stdoutBuf.slice(nl + 1);
          if (!line.trim()) continue;
          let message;
          try {
            message = JSON.parse(line);
          } catch {
            settleReject(
              workerError(
                "BREAKDOWN_FAILED",
                "Breakdown worker emitted invalid response.",
              ),
            );
            try {
              child.kill("SIGTERM");
            } catch {}
            return;
          }
          if (message?.type === "done") {
            settleResolve(message.breakdown);
            return;
          }
          if (message?.type === "error") {
            settleReject(
              workerError(
                message.code || "BREAKDOWN_FAILED",
                message.error || "Space breakdown generation failed.",
              ),
            );
            return;
          }
        }
      });

      child.stderr.on("data", (chunk) => {
        if (stderrBuf.length < 4096) {
          stderrBuf += chunk
            .toString("utf8")
            .slice(0, 4096 - stderrBuf.length);
        }
      });
      child.stdin.on("error", () => {});
      child.stdout.on("error", () => {});

      const requestPayload = {
        dataDir,
        scanId,
        ...(filePath ? { filePath } : {}),
        ...(streamThresholdBytes !== undefined ? { streamThresholdBytes } : {}),
      };
      try {
        child.stdin.write(JSON.stringify(requestPayload) + "\n");
      } catch {}

      const { code } = await child.exitPromise.catch(() => ({ code: 1 }));
      if (!settled) {
        settleReject(
          workerError(
            terminated ? "ABORTED" : "BREAKDOWN_FAILED",
            terminated
              ? "Space breakdown worker terminated."
              : stderrBuf.trim() ||
                `Breakdown worker exited before completing (${code}).`,
          ),
        );
      }
    })();
  });

  const terminate = async () => {
    terminated = true;
    if (activeChild && !activeChild.exited) {
      try {
        activeChild.stdin?.write?.(JSON.stringify({ type: "abort" }) + "\n");
      } catch {}
      try {
        activeChild.kill("SIGTERM");
      } catch {}
    }
    await runPromise;
    settleReject?.(
      workerError("ABORTED", "Space breakdown worker terminated."),
    );
  };

  return { promise, terminate };
}

function writeStdoutFrame(frame) {
  const line = JSON.stringify(frame) + "\n";
  return new Promise((resolve) => {
    process.stdout.write(line, "utf8", () => resolve());
  });
}

async function runCliBreakdownWorker() {
  process.stdout.on("error", () => {});
  process.stdin.on("error", () => {});

  const request = await new Promise((resolve, reject) => {
    let buf = "";
    let resolved = false;
    process.stdin.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).replace(/\r$/, "");
        buf = buf.slice(nl + 1);
        if (!line.trim()) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          if (!resolved) {
            resolved = true;
            reject(
              workerError("BREAKDOWN_FAILED", "Invalid worker command."),
            );
          }
          return;
        }
        if (msg.type === "abort") {
          continue;
        }
        if (!resolved) {
          resolved = true;
          resolve(msg);
        }
      }
    });
    process.stdin.once("end", () => {
      if (!resolved) {
        resolved = true;
        reject(workerError("BREAKDOWN_FAILED", "No worker command received."));
      }
    });
  }).catch(async (error) => {
    await writeStdoutFrame({
      type: "error",
      code: error?.code || "BREAKDOWN_FAILED",
      error: error?.message || "Space breakdown generation failed.",
    });
    return null;
  });

  if (!request) {
    process.stdin.destroy();
    return;
  }

  try {
    const breakdown = await generateSpaceBreakdownFromFile({
      dataDir: request.dataDir,
      scanId: request.scanId,
      filePath: request.filePath,
      streamThresholdBytes: request.streamThresholdBytes,
    });
    await writeStdoutFrame({ type: "done", breakdown });
  } catch (error) {
    await writeStdoutFrame({
      type: "error",
      code: error?.code || "BREAKDOWN_FAILED",
      error: error?.message || "Space breakdown generation failed.",
    });
  } finally {
    process.stdin.destroy();
  }
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  await runCliBreakdownWorker();
}
