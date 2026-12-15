import { randomUUID } from "node:crypto";
import { lstat, mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  isValidScanId,
  reportFilePath,
} from "./inventory-index.mjs";
import {
  streamIndexRecords,
  validateAndReadIndexMeta,
} from "./index-worker.mjs";

const DEFAULT_CHUNK_BYTES = 64 * 1024;
const DEFAULT_SORT_CHUNK_ROWS = 50000;
const DEFAULT_SORT_CHUNK_BYTES = 16 * 1024 * 1024;
const MERGE_FAN_IN = 32;
const META_MAX_CHARS = 2 * 1024 * 1024;

const VALIDATE_KEYS = new Set([
  "options",
  "folderSizing",
  "root",
  "totalBytes",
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

function workerError(code, message, status = 500) {
  return Object.assign(new Error(message), { code, status });
}

export function csvCell(value) {
  return (
    '"' +
    String(value ?? "")
      .replace(/^[=+@\-\t\r]/, "'$&")
      .replaceAll('"', '""') +
    '"'
  );
}

export async function validateReportFilePass1(
  filePath,
  { chunkBytes = DEFAULT_CHUNK_BYTES, signal } = {},
) {
  let lst;
  try {
    lst = await lstat(filePath, { bigint: true });
  } catch (err) {
    if (err?.code === "ENOENT") {
      throw workerError(
        "NOT_FOUND",
        "Saved report is unavailable. Choose another scan or start a new scan.",
        404,
      );
    }
    throw workerError(
      "UNREADABLE_REPORT",
      err?.message || "Saved report is unreadable.",
      400,
    );
  }
  if (lst.isSymbolicLink() || !lst.isFile() || lst.nlink !== 1n) {
    throw workerError(
      "UNREADABLE_REPORT",
      "Saved report must be a singly-linked regular file.",
      400,
    );
  }

  let handle;
  try {
    handle = await open(filePath, "r");
  } catch (err) {
    if (err?.code === "ENOENT") {
      throw workerError(
        "NOT_FOUND",
        "Saved report is unavailable. Choose another scan or start a new scan.",
        404,
      );
    }
    throw workerError(
      "UNREADABLE_REPORT",
      err?.message || "Saved report is unreadable.",
      400,
    );
  }

  const captured = {};
  let sawDirectories = false;
  let fileSize = 0;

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

  let dirInString = false;
  let dirEscaped = false;
  let dirDepth = 0;

  const commitCapturedValue = (jsonText) => {
    captured[currentKey] = JSON.parse(jsonText);
  };

  const processChunkText = (text) => {
    if (!text) return;
    if (state === STATE_TOP_KEY_STRING) keySliceStart = 0;
    else if (state === STATE_CAPTURE_VALUE) capSliceStart = 0;

    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      switch (state) {
        case STATE_INIT: {
          if (isWhitespace(code) || code === 0xfeff) continue;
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
          const capture = VALIDATE_KEYS.has(currentKey);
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
              const seg = text.slice(capSliceStart, i + 1);
              capChars += seg.length;
              if (capChars > META_MAX_CHARS) {
                throw new SyntaxError("Metadata field exceeds size limit.");
              }
              capChunks.push(seg);
              commitCapturedValue(capChunks.join(""));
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
                const seg = text.slice(capSliceStart, i + 1);
                capChars += seg.length;
                if (capChars > META_MAX_CHARS) {
                  throw new SyntaxError("Metadata field exceeds size limit.");
                }
                capChunks.push(seg);
                commitCapturedValue(capChunks.join(""));
                capChunks = null;
                state = STATE_TOP_COMMA_OR_END;
              }
            }
            continue;
          }
          if (isWhitespace(code) || code === 44 || code === 125) {
            const seg = text.slice(capSliceStart, i);
            capChars += seg.length;
            if (capChars > META_MAX_CHARS) {
              throw new SyntaxError("Metadata field exceeds size limit.");
            }
            capChunks.push(seg);
            commitCapturedValue(capChunks.join(""));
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
            dirInString = false;
            dirEscaped = false;
            dirDepth = 1;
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
    } else if (state === STATE_CAPTURE_VALUE) {
      const seg = text.slice(capSliceStart);
      capChars += seg.length;
      if (capChars > META_MAX_CHARS) {
        throw new SyntaxError("Metadata field exceeds size limit.");
      }
      capChunks.push(seg);
    }
  };

  try {
    const st = await handle.stat();
    fileSize = st.size;
    const buffer = Buffer.allocUnsafe(chunkBytes);
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let pos = 0;
    while (true) {
      if (signal?.aborted) {
        throw workerError("ABORTED", "Report validation aborted.", 409);
      }
      const { bytesRead } = await handle.read(buffer, 0, chunkBytes, pos);
      if (!bytesRead) break;
      pos += bytesRead;
      processChunkText(
        decoder.decode(buffer.subarray(0, bytesRead), { stream: true }),
      );
    }
    const tail = decoder.decode();
    if (tail) processChunkText(tail);
    if (state !== STATE_DONE) {
      throw new SyntaxError("Unexpected end of JSON input.");
    }
  } catch (err) {
    await handle.close().catch(() => {});
    if (err?.code === "ABORTED" || err?.code === "NOT_FOUND") throw err;
    throw workerError(
      "UNREADABLE_REPORT",
      "Saved report is unreadable. Start a new folder scan.",
      400,
    );
  }

  if (
    !sawDirectories ||
    captured.options?.operation !== "folder-sizes" ||
    captured.folderSizing?.accountingVersion !== 2 ||
    typeof captured.root !== "string" ||
    !captured.root ||
    !Number.isSafeInteger(captured.totalBytes) ||
    captured.totalBytes < 0
  ) {
    await handle.close().catch(() => {});
    throw workerError(
      "UNSUPPORTED_REPORT",
      "This report format is unsupported. Start a new folder scan.",
      400,
    );
  }

  return { handle, fileSize };
}

async function streamReportPass2({
  reqId,
  handle,
  fileSize,
  wrapExport,
  chunkBytes,
  emitFrame,
  waitForAck,
  signal,
}) {
  try {
    const headers = {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      ...(wrapExport
        ? { "Content-Disposition": 'attachment; filename="reclaim-report.json"' }
        : {}),
    };
    await emitFrame({ id: reqId, type: "headers", headers });
    await waitForAck();

    if (wrapExport) {
      await emitFrame({ id: reqId, type: "chunk", data: '{"scan":' });
      await waitForAck();
    }

    const buffer = Buffer.allocUnsafe(chunkBytes);
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let pos = 0;

    while (true) {
      if (signal?.aborted) {
        throw workerError("ABORTED", "Report stream aborted.", 409);
      }
      const { bytesRead } = await handle.read(buffer, 0, chunkBytes, pos);
      if (!bytesRead) break;
      pos += bytesRead;
      const text = decoder.decode(buffer.subarray(0, bytesRead), {
        stream: true,
      });
      if (text) {
        await emitFrame({ id: reqId, type: "chunk", data: text });
        await waitForAck();
      }
    }
    const tail = decoder.decode();
    if (tail) {
      await emitFrame({ id: reqId, type: "chunk", data: tail });
      await waitForAck();
    }
    if (pos !== fileSize) {
      throw workerError(
        "UNREADABLE_REPORT",
        "Saved report changed while streaming.",
        500,
      );
    }

    if (wrapExport) {
      await emitFrame({
        id: reqId,
        type: "chunk",
        data: ',"sizeBasis":"Logical bytes, not measured allocated disk savings"}',
      });
      await waitForAck();
    }

    await emitFrame({ id: reqId, type: "end" });
  } finally {
    await handle.close().catch(() => {});
  }
}

function compareSortEntriesDesc(a, b) {
  if (a[0] !== b[0]) return b[0] - a[0];
  return a[2] < b[2] ? -1 : a[2] > b[2] ? 1 : 0;
}

async function writeSortedRunFile(filePath, entries) {
  const handle = await open(filePath, "wx", 0o600);
  try {
    let buffer = "";
    const flush = async () => {
      if (!buffer) return;
      const bytes = Buffer.from(buffer, "utf8");
      buffer = "";
      let offset = 0;
      while (offset < bytes.length) {
        const res = await handle.write(bytes, offset, bytes.length - offset);
        offset += res.bytesWritten;
      }
    };
    for (let i = 0; i < entries.length; i++) {
      buffer += JSON.stringify(entries[i]) + "\n";
      if (buffer.length >= 65536) {
        await flush();
      }
    }
    await flush();
  } finally {
    await handle.close().catch(() => {});
  }
}

async function createRunLineReader(filePath, chunkBytes = 16 * 1024) {
  const handle = await open(filePath, "r");
  const buffer = Buffer.allocUnsafe(chunkBytes);
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let leftover = "";
  let eof = false;

  const nextEntry = async () => {
    while (true) {
      const nl = leftover.indexOf("\n");
      if (nl >= 0) {
        const line = leftover.slice(0, nl).replace(/\r$/, "");
        leftover = leftover.slice(nl + 1);
        if (!line) continue;
        return JSON.parse(line);
      }
      if (eof) {
        if (leftover.trim()) {
          const line = leftover.replace(/\r$/, "");
          leftover = "";
          return JSON.parse(line);
        }
        return null;
      }
      const { bytesRead } = await handle.read(buffer, 0, chunkBytes, null);
      if (!bytesRead) {
        eof = true;
        leftover += decoder.decode();
      } else {
        leftover += decoder.decode(buffer.subarray(0, bytesRead), {
          stream: true,
        });
      }
    }
  };

  const close = async () => {
    await handle.close().catch(() => {});
  };

  return { nextEntry, close };
}

class RunMergeMinHeap {
  constructor() {
    this.nodes = [];
  }
  get size() {
    return this.nodes.length;
  }
  push(node) {
    this.nodes.push(node);
    this._siftUp(this.nodes.length - 1);
  }
  pop() {
    const top = this.nodes[0];
    const last = this.nodes.pop();
    if (this.nodes.length > 0 && last) {
      this.nodes[0] = last;
      this._siftDown(0);
    }
    return top;
  }
  _siftUp(idx) {
    while (idx > 0) {
      const parent = (idx - 1) >> 1;
      if (
        compareSortEntriesDesc(
          this.nodes[idx].entry,
          this.nodes[parent].entry,
        ) < 0
      ) {
        const tmp = this.nodes[idx];
        this.nodes[idx] = this.nodes[parent];
        this.nodes[parent] = tmp;
        idx = parent;
      } else {
        break;
      }
    }
  }
  _siftDown(idx) {
    const n = this.nodes.length;
    while (true) {
      let best = idx;
      const left = idx * 2 + 1;
      const right = left + 1;
      if (
        left < n &&
        compareSortEntriesDesc(this.nodes[left].entry, this.nodes[best].entry) <
          0
      ) {
        best = left;
      }
      if (
        right < n &&
        compareSortEntriesDesc(
          this.nodes[right].entry,
          this.nodes[best].entry,
        ) < 0
      ) {
        best = right;
      }
      if (best === idx) break;
      const tmp = this.nodes[idx];
      this.nodes[idx] = this.nodes[best];
      this.nodes[best] = tmp;
      idx = best;
    }
  }
}

async function mergeRunGroupToDisk(runPaths, outPath, signal) {
  const readers = [];
  const handle = await open(outPath, "wx", 0o600);
  try {
    const heap = new RunMergeMinHeap();
    for (const rp of runPaths) {
      const reader = await createRunLineReader(rp);
      readers.push(reader);
      const first = await reader.nextEntry();
      if (first) heap.push({ entry: first, reader });
    }
    let buffer = "";
    const flush = async () => {
      if (!buffer) return;
      const bytes = Buffer.from(buffer, "utf8");
      buffer = "";
      let offset = 0;
      while (offset < bytes.length) {
        const res = await handle.write(bytes, offset, bytes.length - offset);
        offset += res.bytesWritten;
      }
    };
    while (heap.size > 0) {
      if (signal?.aborted) {
        throw workerError("ABORTED", "CSV export aborted.", 409);
      }
      const top = heap.pop();
      buffer += JSON.stringify(top.entry) + "\n";
      if (buffer.length >= 65536) await flush();
      const next = await top.reader.nextEntry();
      if (next) heap.push({ entry: next, reader: top.reader });
    }
    await flush();
  } finally {
    await handle.close().catch(() => {});
    await Promise.all(readers.map((r) => r.close()));
  }
}

async function* iterateMergedRuns(runPaths, signal) {
  const readers = [];
  try {
    const heap = new RunMergeMinHeap();
    for (const rp of runPaths) {
      const reader = await createRunLineReader(rp);
      readers.push(reader);
      const first = await reader.nextEntry();
      if (first) heap.push({ entry: first, reader });
    }
    while (heap.size > 0) {
      if (signal?.aborted) {
        throw workerError("ABORTED", "CSV export aborted.", 409);
      }
      const top = heap.pop();
      yield top.entry;
      const next = await top.reader.nextEntry();
      if (next) heap.push({ entry: next, reader: top.reader });
    }
  } finally {
    await Promise.all(readers.map((r) => r.close()));
  }
}

async function streamCsvExport({
  reqId,
  dataDir,
  scanId,
  chunkBytes = DEFAULT_CHUNK_BYTES,
  sortChunkRows = DEFAULT_SORT_CHUNK_ROWS,
  sortChunkBytes = DEFAULT_SORT_CHUNK_BYTES,
  emitFrame,
  waitForAck,
  signal,
}) {
  const { meta, ndjsonFile } = await validateAndReadIndexMeta(dataDir, scanId);
  const minimumBytes =
    Number.isSafeInteger(meta.folderSizing?.minimumBytes) &&
    meta.folderSizing.minimumBytes >= 0
      ? meta.folderSizing.minimumBytes
      : Number.isSafeInteger(meta.options?.folderMinBytes) &&
          meta.options.folderMinBytes >= 0
        ? meta.options.folderMinBytes
        : 0;

  const coverageLabel = meta.folderSizing?.estimated
    ? "Estimated mix of saved and current metadata"
    : meta.folderSizing?.scopeComplete
      ? "Complete for scan rules"
      : "Partial lower bound";

  let sortDir = null;
  let runFiles = [];
  let runCounter = 0;

  try {
    let chunk = [];
    let chunkMemBytes = 0;

    const spillChunk = async () => {
      if (chunk.length === 0) return;
      if (!sortDir) {
        sortDir = await mkdtemp(path.join(tmpdir(), "reclaim-csv-sort-"));
      }
      chunk.sort(compareSortEntriesDesc);
      const runPath = path.join(sortDir, `run-${runCounter++}.ndjson`);
      await writeSortedRunFile(runPath, chunk);
      runFiles.push(runPath);
      chunk = [];
      chunkMemBytes = 0;
    };

    for await (const raw of streamIndexRecords(ndjsonFile, {
      expectedCount: meta.recordCount,
      chunkBytes,
      signal,
    })) {
      if (typeof raw?.p !== "string" || !raw.p) {
        throw workerError(
          "INDEX_UNAVAILABLE",
          "Inventory index contains a malformed record.",
          500,
        );
      }
      if (!Number.isSafeInteger(raw.b) || raw.b <= minimumBytes) continue;
      const f = Number.isSafeInteger(raw.f) && raw.f >= 0 ? raw.f : 0;
      chunk.push([raw.b, f, raw.p]);
      chunkMemBytes += raw.p.length + 64;
      if (chunk.length >= sortChunkRows || chunkMemBytes >= sortChunkBytes) {
        await spillChunk();
      }
    }

    if (runFiles.length > 0 && chunk.length > 0) {
      await spillChunk();
    } else if (runFiles.length === 0) {
      chunk.sort(compareSortEntriesDesc);
    }

    // Reduce run count if > MERGE_FAN_IN to bound open file descriptors.
    while (runFiles.length > MERGE_FAN_IN) {
      const nextRound = [];
      for (let i = 0; i < runFiles.length; i += MERGE_FAN_IN) {
        const group = runFiles.slice(i, i + MERGE_FAN_IN);
        if (group.length === 1) {
          nextRound.push(group[0]);
          continue;
        }
        const mergedPath = path.join(sortDir, `run-${runCounter++}.ndjson`);
        await mergeRunGroupToDisk(group, mergedPath, signal);
        nextRound.push(mergedPath);
        await Promise.all(group.map((p) => rm(p, { force: true }).catch(() => {})));
      }
      runFiles = nextRound;
    }

    await emitFrame({
      id: reqId,
      type: "headers",
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Cache-Control": "no-store",
        "Content-Disposition": 'attachment; filename="reclaim-folders.csv"',
      },
    });
    await waitForAck();

    const headerLine =
      "\uFEFF" +
      ["Folder path", "Recursive logical bytes", "Files", "Coverage"]
        .map(csvCell)
        .join(",");
    let outBuf = headerLine;

    const flushOut = async (force = false) => {
      if (!outBuf) return;
      if (!force && outBuf.length < chunkBytes) return;
      const data = outBuf;
      outBuf = "";
      await emitFrame({ id: reqId, type: "chunk", data });
      await waitForAck();
    };

    const rowIterator =
      runFiles.length > 0 ? iterateMergedRuns(runFiles, signal) : chunk;

    for await (const [bytes, files, folderPath] of rowIterator) {
      if (signal?.aborted) {
        throw workerError("ABORTED", "CSV export aborted.", 409);
      }
      outBuf +=
        "\r\n" +
        [folderPath, bytes, files, coverageLabel].map(csvCell).join(",");
      await flushOut(false);
    }
    await flushOut(true);
    await emitFrame({ id: reqId, type: "end" });
  } finally {
    if (sortDir) {
      await rm(sortDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

function writeStdoutFrame(frame) {
  const line = JSON.stringify(frame) + "\n";
  return new Promise((resolve) => {
    process.stdout.write(line, "utf8", () => resolve());
  });
}

async function runCliWorker() {
  const controller = new AbortController();
  process.stdout.on("error", () => {});
  process.stdin.on("error", () => {});

  let request = null;
  let ackCount = 0;
  let ackResolve = null;
  let ackReject = null;
  let reqResolve = null;
  let reqReject = null;

  const requestPromise = new Promise((resolve, reject) => {
    reqResolve = resolve;
    reqReject = reject;
  });

  const waitForAck = () => {
    if (controller.signal.aborted) {
      return Promise.reject(workerError("ABORTED", "Stream aborted.", 409));
    }
    if (ackCount > 0) {
      ackCount -= 1;
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      ackResolve = resolve;
      ackReject = reject;
    });
  };

  let stdinBuf = "";
  process.stdin.on("data", (chunk) => {
    stdinBuf += chunk.toString("utf8");
    let nl;
    while ((nl = stdinBuf.indexOf("\n")) >= 0) {
      const line = stdinBuf.slice(0, nl).replace(/\r$/, "");
      stdinBuf = stdinBuf.slice(nl + 1);
      if (!line.trim()) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        if (!request) {
          reqReject(workerError("INVALID_REQUEST", "Invalid worker command.", 400));
        }
        return;
      }
      if (!request) {
        request = msg;
        reqResolve(msg);
        continue;
      }
      if (msg.type === "abort") {
        controller.abort();
        if (ackReject) {
          const rj = ackReject;
          ackResolve = null;
          ackReject = null;
          rj(workerError("ABORTED", "Stream aborted.", 409));
        }
        continue;
      }
      if (msg.type === "ack") {
        if (ackResolve) {
          const rs = ackResolve;
          ackResolve = null;
          ackReject = null;
          rs();
        } else {
          ackCount += 1;
        }
      }
    }
  });

  process.stdin.once("end", () => {
    if (!request) {
      reqReject(workerError("INVALID_REQUEST", "No command received.", 400));
    } else {
      controller.abort();
      if (ackReject) {
        const rj = ackReject;
        ackResolve = null;
        ackReject = null;
        rj(workerError("ABORTED", "Stream aborted.", 409));
      }
    }
  });

  try {
    const req = await requestPromise;
    if (!isValidScanId(req.scanId)) {
      throw workerError(
        "INVALID_SCAN_ID",
        "Choose a valid scan identifier.",
        400,
      );
    }
    const chunkBytes =
      Number.isSafeInteger(req.chunkBytes) && req.chunkBytes >= 1024
        ? req.chunkBytes
        : DEFAULT_CHUNK_BYTES;

    if (req.mode === "get-report" || req.mode === "export-json") {
      const filePath =
        req.filePath || reportFilePath(path.resolve(req.dataDir), req.scanId);
      const { handle, fileSize } = await validateReportFilePass1(filePath, {
        chunkBytes,
        signal: controller.signal,
      });
      await streamReportPass2({
        reqId: req.id,
        handle,
        fileSize,
        wrapExport: req.mode === "export-json" || Boolean(req.wrapExport),
        chunkBytes,
        emitFrame: writeStdoutFrame,
        waitForAck,
        signal: controller.signal,
      });
    } else if (req.mode === "export-csv") {
      await streamCsvExport({
        reqId: req.id,
        dataDir: path.resolve(req.dataDir),
        scanId: req.scanId,
        chunkBytes,
        ...(Number.isSafeInteger(req.sortChunkRows) && req.sortChunkRows > 0
          ? { sortChunkRows: req.sortChunkRows }
          : {}),
        ...(Number.isSafeInteger(req.sortChunkBytes) && req.sortChunkBytes > 0
          ? { sortChunkBytes: req.sortChunkBytes }
          : {}),
        emitFrame: writeStdoutFrame,
        waitForAck,
        signal: controller.signal,
      });
    } else {
      throw workerError(
        "INVALID_REQUEST",
        `Unsupported report worker mode: ${String(req.mode)}`,
        400,
      );
    }
  } catch (err) {
    await writeStdoutFrame({
      id: request?.id,
      type: "error",
      code: err?.code || "UNREADABLE_REPORT",
      status: err?.status || 500,
      error: err?.message || "Report streaming failed.",
    });
  } finally {
    process.stdin.destroy();
  }
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  await runCliWorker();
}
