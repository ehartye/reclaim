import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, open, readFile, rm, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildIndexMetaFromReport,
  buildIndexRecordFromDir,
  indexMetaPath,
  indexRecordsPath,
  intelligenceDirPath,
  isValidScanId,
  publishIndexFiles,
  reportFilePath,
} from "./inventory-index.mjs";
import {
  classifyOmissionReason,
  emptyOmissionCounters,
  isValidIsoDate,
  MAX_OMISSION_DETAILS,
} from "../shared/inventory-evidence.ts";
import { isPathWithin, pathBasename, pathKey } from "../shared/space-breakdown.ts";

const DEFAULT_CHUNK_BYTES = 64 * 1024;
const DIR_MAX_CHARS = 512 * 1024;
const META_MAX_CHARS = 2 * 1024 * 1024;
const LIST_ITEM_MAX_CHARS = 256 * 1024;

const SMALL_KEYS = new Set([
  "id",
  "root",
  "name",
  "status",
  "startedAt",
  "completedAt",
  "durationMs",
  "totalBytes",
  "fileCount",
  "directoryCount",
  "options",
  "folderSizing",
  "disk",
  "lifecycle",
  "coverage",
  "freshness",
  "sizeEvidence",
  "policyKey",
  "volumeId",
  "rootDirId",
]);

const BOUNDED_ARRAY_KEYS = new Set(["skipped", "errors", "notices"]);

const GENERATED_NAMES = new Set([
  "node_modules",
  "build",
  "dist",
  ".next",
  "out",
  "target",
  "bin",
  "obj",
  "intermediate",
  "library",
  ".godot",
  ".venv",
  "venv",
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
const STATE_LIST_ITEM_OR_END = 11;
const STATE_LIST_ITEM_CAPTURE = 12;
const STATE_LIST_COMMA_OR_END = 13;
const STATE_DONE = 14;

function isWhitespace(code) {
  return code === 32 || code === 9 || code === 10 || code === 13;
}

function workerError(code, message, status = 500) {
  return Object.assign(new Error(message), { code, status });
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

async function parseScanReportStream(
  reportPath,
  { chunkBytes = DEFAULT_CHUNK_BYTES, signal, onDirectory, skipDirectories = false } = {},
) {
  let handle;
  try {
    handle = await open(reportPath, "r");
  } catch (error) {
    if (error?.code === "ENOENT") {
      throw workerError(
        "NOT_FOUND",
        "Saved report is unavailable. Choose another scan or start a new scan.",
        404,
      );
    }
    throw workerError(
      "UNREADABLE_REPORT",
      error?.message || "Saved report is unreadable.",
      400,
    );
  }

  let fileStat;
  let lstatInfo;
  try {
    lstatInfo = await lstat(reportPath, { bigint: true });
    if (
      lstatInfo.isSymbolicLink() ||
      !lstatInfo.isFile() ||
      lstatInfo.nlink !== 1n
    ) {
      throw workerError(
        "UNREADABLE_REPORT",
        "Saved report must be a singly-linked regular file.",
        400,
      );
    }
    fileStat = await handle.stat();
  } catch (err) {
    await handle.close().catch(() => {});
    if (err?.code) throw err;
    throw workerError("UNREADABLE_REPORT", "Saved report is unreadable.", 400);
  }

  const report = {};
  const skippedList = [];
  const errorsList = [];
  const noticesList = [];
  const streamedOmissions = emptyOmissionCounters();
  const streamedOmissionDetails = [];
  let streamedOmittedDetailCount = 0;

  let sawDirectories = false;
  let sawLegacyDirWithoutEvidence = false;
  let sawPostDirEvidenceMeta = false;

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

  let dirChunks = null;
  let dirSliceStart = 0;
  let dirInString = false;
  let dirEscaped = false;
  let dirDepth = 0;
  let dirChars = 0;

  let listChunks = null;
  let listSliceStart = 0;
  let listMode = "primitive";
  let listInString = false;
  let listEscaped = false;
  let listDepth = 0;
  let listChars = 0;
  let listOverflow = false;

  const commitCapturedValue = (jsonText) => {
    const parsed = JSON.parse(jsonText);
    report[currentKey] = parsed;
    if (
      sawDirectories &&
      (currentKey === "completedAt" ||
        currentKey === "status" ||
        currentKey === "coverage")
    ) {
      sawPostDirEvidenceMeta = true;
    }
  };

  const commitListItem = (jsonText) => {
    let parsed;
    try {
      parsed = JSON.parse(jsonText);
    } catch (err) {
      throw new SyntaxError("Malformed item in report list.");
    }
    if (currentKey === "notices") {
      if (noticesList.length < MAX_OMISSION_DETAILS) {
        noticesList.push(parsed);
      }
      return;
    }
    if (currentKey === "skipped" || currentKey === "errors") {
      if (sawDirectories) {
        sawPostDirEvidenceMeta = true;
      }
      const targetList = currentKey === "skipped" ? skippedList : errorsList;
      if (targetList.length < MAX_OMISSION_DETAILS) {
        targetList.push(parsed);
      }
      if (isPlainObject(parsed)) {
        const source = currentKey === "skipped" ? "skip" : "error";
        const kind = classifyOmissionReason(parsed.reason, source);
        streamedOmissions[kind] += 1;
        if (streamedOmissionDetails.length < MAX_OMISSION_DETAILS) {
          streamedOmissionDetails.push({
            kind,
            path: typeof parsed.path === "string" ? parsed.path : "",
            reason:
              typeof parsed.reason === "string"
                ? parsed.reason
                : source === "skip"
                  ? "Skipped entry"
                  : "Scan error",
          });
        } else {
          streamedOmittedDetailCount += 1;
        }
      }
    }
  };

  const pendingDirs = [];

  const processChunkText = (text) => {
    if (!text) return;
    if (state === STATE_TOP_KEY_STRING) keySliceStart = 0;
    else if (state === STATE_CAPTURE_VALUE) capSliceStart = 0;
    else if (state === STATE_DIRS_OBJ) dirSliceStart = 0;
    else if (state === STATE_LIST_ITEM_CAPTURE) listSliceStart = 0;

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
          if (BOUNDED_ARRAY_KEYS.has(currentKey) && code === 91) {
            state = STATE_LIST_ITEM_OR_END;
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
            dirChunks = skipDirectories ? null : [];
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
              if (!skipDirectories) {
                const seg = text.slice(dirSliceStart, i + 1);
                dirChars += seg.length;
                if (dirChars > DIR_MAX_CHARS) {
                  throw new SyntaxError("Directory entry exceeds size limit.");
                }
                dirChunks.push(seg);
                const dirObj = JSON.parse(dirChunks.join(""));
                dirChunks = null;
                if (!dirObj?.sizeEvidence?.kind) {
                  sawLegacyDirWithoutEvidence = true;
                }
                pendingDirs.push(dirObj);
              }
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
        case STATE_LIST_ITEM_OR_END: {
          if (isWhitespace(code)) continue;
          if (code === 93) {
            state = STATE_TOP_COMMA_OR_END;
            continue;
          }
          if (code === 34) {
            listMode = "string";
            listInString = true;
            listEscaped = false;
            listDepth = 0;
          } else if (code === 123 || code === 91) {
            listMode = "compound";
            listInString = false;
            listEscaped = false;
            listDepth = 1;
          } else {
            listMode = "primitive";
            listInString = false;
            listEscaped = false;
            listDepth = 0;
          }
          listChunks = [];
          listSliceStart = i;
          listChars = 0;
          listOverflow = false;
          state = STATE_LIST_ITEM_CAPTURE;
          continue;
        }
        case STATE_LIST_ITEM_CAPTURE: {
          if (listMode === "string") {
            if (listEscaped) {
              listEscaped = false;
              continue;
            }
            if (code === 92) {
              listEscaped = true;
              continue;
            }
            if (code === 34) {
              if (!listOverflow) {
                const seg = text.slice(listSliceStart, i + 1);
                listChars += seg.length;
                if (listChars <= LIST_ITEM_MAX_CHARS) {
                  listChunks.push(seg);
                  commitListItem(listChunks.join(""));
                }
              }
              listChunks = null;
              state = STATE_LIST_COMMA_OR_END;
            }
            continue;
          }
          if (listMode === "compound") {
            if (listInString) {
              if (listEscaped) listEscaped = false;
              else if (code === 92) listEscaped = true;
              else if (code === 34) listInString = false;
              continue;
            }
            if (code === 34) {
              listInString = true;
              continue;
            }
            if (code === 123 || code === 91) {
              listDepth++;
              continue;
            }
            if (code === 125 || code === 93) {
              listDepth--;
              if (listDepth === 0) {
                if (!listOverflow) {
                  const seg = text.slice(listSliceStart, i + 1);
                  listChars += seg.length;
                  if (listChars <= LIST_ITEM_MAX_CHARS) {
                    listChunks.push(seg);
                    commitListItem(listChunks.join(""));
                  }
                }
                listChunks = null;
                state = STATE_LIST_COMMA_OR_END;
              }
            }
            continue;
          }
          if (isWhitespace(code) || code === 44 || code === 93) {
            if (!listOverflow) {
              const seg = text.slice(listSliceStart, i);
              listChars += seg.length;
              if (listChars <= LIST_ITEM_MAX_CHARS) {
                listChunks.push(seg);
                commitListItem(listChunks.join(""));
              }
            }
            listChunks = null;
            if (code === 44) state = STATE_LIST_ITEM_OR_END;
            else if (code === 93) state = STATE_TOP_COMMA_OR_END;
            else state = STATE_LIST_COMMA_OR_END;
          }
          continue;
        }
        case STATE_LIST_COMMA_OR_END: {
          if (isWhitespace(code)) continue;
          if (code === 44) {
            state = STATE_LIST_ITEM_OR_END;
            continue;
          }
          if (code === 93) {
            state = STATE_TOP_COMMA_OR_END;
            continue;
          }
          throw new SyntaxError("Expected ',' or ']' in report array.");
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
    } else if (state === STATE_DIRS_OBJ && !skipDirectories) {
      const seg = text.slice(dirSliceStart);
      dirChars += seg.length;
      if (dirChars > DIR_MAX_CHARS) {
        throw new SyntaxError("Directory entry exceeds size limit.");
      }
      dirChunks.push(seg);
    } else if (state === STATE_LIST_ITEM_CAPTURE && !listOverflow) {
      const seg = text.slice(listSliceStart);
      listChars += seg.length;
      if (listChars <= LIST_ITEM_MAX_CHARS) {
        listChunks.push(seg);
      } else {
        listOverflow = true;
        listChunks = null;
      }
    }
  };

  const hash = createHash("sha256");
  try {
    const buffer = Buffer.allocUnsafe(chunkBytes);
    const decoder = new TextDecoder("utf-8", { fatal: true });
    while (true) {
      if (signal?.aborted) {
        throw workerError("ABORTED", "Index import aborted.", 409);
      }
      const { bytesRead } = await handle.read(buffer, 0, chunkBytes, null);
      if (!bytesRead) break;
      const slice = buffer.subarray(0, bytesRead);
      hash.update(slice);
      processChunkText(decoder.decode(slice, { stream: true }));
      if (pendingDirs.length && onDirectory) {
        for (let d = 0; d < pendingDirs.length; d++) {
          await onDirectory(pendingDirs[d], report);
        }
        pendingDirs.length = 0;
      }
    }
    const tail = decoder.decode();
    if (tail) {
      processChunkText(tail);
    }
    if (pendingDirs.length && onDirectory) {
      for (let d = 0; d < pendingDirs.length; d++) {
        await onDirectory(pendingDirs[d], report);
      }
      pendingDirs.length = 0;
    }
    if (state !== STATE_DONE) {
      throw new SyntaxError("Unexpected end of JSON input.");
    }
  } catch (error) {
    if (error?.code === "NOT_FOUND" || error?.code === "ABORTED") throw error;
    if (error?.code === "UNREADABLE_REPORT" || error?.code === "UNSUPPORTED_REPORT") {
      throw error;
    }
    throw workerError(
      "UNREADABLE_REPORT",
      error?.message || "Saved report is unreadable.",
      400,
    );
  } finally {
    await handle.close().catch(() => {});
  }

  report.skipped = skippedList;
  report.errors = errorsList;
  report.notices = noticesList;

  // If omissions exceeded 1000 items, attach full streamed omission summary when report.coverage wasn't stored.
  if (
    !report.coverage &&
    (streamedOmittedDetailCount > 0 ||
      streamedOmissions.policyExcluded +
        streamedOmissions.protected +
        streamedOmissions.unavailable +
        streamedOmissions.changed +
        streamedOmissions.limited >
        0)
  ) {
    report._streamedOmissions = {
      omissions: streamedOmissions,
      details: streamedOmissionDetails,
      omittedDetailCount: streamedOmittedDetailCount,
    };
  }

  return {
    report,
    sawDirectories,
    needsSecondPass: sawLegacyDirWithoutEvidence && sawPostDirEvidenceMeta,
    fileStat,
    sourceSha256: hash.digest("hex"),
  };
}

function createBufferedNdjsonWriter(handle) {
  let buffer = "";
  let ndjsonBytes = 0;
  let recordCount = 0;

  const flush = async () => {
    if (!buffer) return;
    const bytes = Buffer.from(buffer, "utf8");
    buffer = "";
    let offset = 0;
    while (offset < bytes.length) {
      const res = await handle.write(bytes, offset, bytes.length - offset);
      offset += res.bytesWritten;
    }
    ndjsonBytes += bytes.length;
  };

  const writeLine = async (record) => {
    buffer += JSON.stringify(record) + "\n";
    recordCount += 1;
    if (buffer.length >= 65536) {
      await flush();
    }
  };

  return {
    writeLine,
    flush,
    getStats: () => ({ ndjsonBytes, recordCount }),
  };
}

export async function streamImportScanReport({
  dataDir,
  scanId,
  filePath,
  chunkBytes = DEFAULT_CHUNK_BYTES,
  signal,
} = {}) {
  if (!isValidScanId(scanId)) {
    throw workerError("INVALID_SCAN_ID", "Choose a valid scan identifier.", 400);
  }
  const resolvedDir = path.resolve(dataDir);
  const reportPath = filePath || reportFilePath(resolvedDir, scanId);
  const intelDir = intelligenceDirPath(resolvedDir);
  await mkdir(intelDir, { recursive: true });

  let ndjsonTempPath = `${indexRecordsPath(resolvedDir, scanId)}.${randomUUID()}.tmp`;
  let handle = await open(ndjsonTempPath, "wx", 0o600);
  let writer = createBufferedNdjsonWriter(handle);
  let handleClosed = false;
  let published = false;

  try {
    const pass1 = await parseScanReportStream(reportPath, {
      chunkBytes,
      signal,
      onDirectory: async (dir, partialReport) => {
        const record = buildIndexRecordFromDir(dir, partialReport);
        await writer.writeLine(record);
      },
    });

    const { report, sawDirectories, needsSecondPass, fileStat, sourceSha256 } =
      pass1;

    if (
      !report ||
      !sawDirectories ||
      report.options?.operation !== "folder-sizes" ||
      report.folderSizing?.accountingVersion !== 2 ||
      typeof report.root !== "string" ||
      !report.root ||
      !Number.isSafeInteger(report.totalBytes) ||
      report.totalBytes < 0
    ) {
      throw workerError(
        "UNSUPPORTED_REPORT",
        "This report format is unsupported. Start a new folder scan.",
        400,
      );
    }

    if (needsSecondPass) {
      await handle.close();
      handleClosed = true;
      await rm(ndjsonTempPath, { force: true }).catch(() => {});
      ndjsonTempPath = `${indexRecordsPath(resolvedDir, scanId)}.${randomUUID()}.tmp`;
      handle = await open(ndjsonTempPath, "wx", 0o600);
      handleClosed = false;
      writer = createBufferedNdjsonWriter(handle);

      const fullReportMeta = {
        root: report.root,
        status: report.status,
        completedAt: report.completedAt,
        skipped: report.skipped,
        errors: report.errors,
        coverage: report.coverage,
      };
      await parseScanReportStream(reportPath, {
        chunkBytes,
        signal,
        onDirectory: async (dir) => {
          const record = buildIndexRecordFromDir(dir, fullReportMeta);
          await writer.writeLine(record);
        },
      });
    }

    await writer.flush();
    await handle.sync();
    await handle.close();
    handleClosed = true;

    const { ndjsonBytes, recordCount } = writer.getStats();
    const metaPayload = buildIndexMetaFromReport(scanId, report, {
      sourceFileSize: fileStat.size,
      sourceMtimeMs: fileStat.mtimeMs,
      sourceIno: String(fileStat.ino),
      sourceDev: String(fileStat.dev),
      sourceSha256,
      recordCount,
      ndjsonBytes,
    });

    // If streamed omissions exceeded 1000 entries and coverage wasn't already persisted, merge exact counters.
    if (report._streamedOmissions && !report.coverage) {
      metaPayload.coverage = {
        ...metaPayload.coverage,
        omissions: report._streamedOmissions.omissions,
        details: report._streamedOmissions.details,
        omittedDetailCount: report._streamedOmissions.omittedDetailCount,
      };
    }

    await publishIndexFiles({
      dataDir: resolvedDir,
      scanId,
      ndjsonTempPath,
      metaPayload,
    });
    published = true;
    return metaPayload;
  } finally {
    if (!handleClosed) {
      await handle.close().catch(() => {});
    }
    if (!published) {
      await rm(ndjsonTempPath, { force: true }).catch(() => {});
    }
  }
}

export async function validateAndReadIndexMeta(dataDir, scanId) {
  if (!isValidScanId(scanId)) {
    throw workerError("INVALID_SCAN_ID", "Choose a valid scan identifier.", 400);
  }
  const metaFile = indexMetaPath(dataDir, scanId);
  const ndjsonFile = indexRecordsPath(dataDir, scanId);
  const reportFile = reportFilePath(dataDir, scanId);

  let metaStat;
  let ndjsonStat;
  let meta;
  try {
    const metaLstat = await lstat(metaFile, { bigint: true });
    if (
      metaLstat.isSymbolicLink() ||
      !metaLstat.isFile() ||
      metaLstat.nlink !== 1n ||
      metaLstat.size > 16n * 1024n * 1024n
    ) {
      throw workerError(
        "INDEX_UNAVAILABLE",
        "Inventory index metadata is unsafe or oversized.",
        500,
      );
    }
    metaStat = await stat(metaFile);
    const ndjsonLstat = await lstat(ndjsonFile, { bigint: true });
    if (
      ndjsonLstat.isSymbolicLink() ||
      !ndjsonLstat.isFile() ||
      ndjsonLstat.nlink !== 1n
    ) {
      throw workerError(
        "INDEX_UNAVAILABLE",
        "Inventory index records file is unsafe.",
        500,
      );
    }
    ndjsonStat = await stat(ndjsonFile);
    meta = JSON.parse(await readFile(metaFile, "utf8"));
  } catch (err) {
    if (err?.code === "INDEX_UNAVAILABLE") throw err;
    throw workerError(
      "INDEX_UNAVAILABLE",
      "Inventory index is unavailable or corrupt.",
      500,
    );
  }

  if (
    !isPlainObject(meta) ||
    meta.version !== 1 ||
    meta.schema !== "reclaim.inventory-index/1" ||
    meta.scanId !== scanId ||
    typeof meta.root !== "string" ||
    !meta.root ||
    !Number.isSafeInteger(meta.recordCount) ||
    meta.recordCount < 0 ||
    !Number.isSafeInteger(meta.ndjsonBytes) ||
    meta.ndjsonBytes < 0 ||
    ndjsonStat.size !== meta.ndjsonBytes
  ) {
    throw workerError(
      "INDEX_UNAVAILABLE",
      "Inventory index validation failed.",
      500,
    );
  }

  try {
    const reportSt = await stat(reportFile);
    if (
      reportSt.size !== meta.sourceFileSize ||
      reportSt.mtimeMs !== meta.sourceMtimeMs
    ) {
      throw workerError(
        "INDEX_UNAVAILABLE",
        "Inventory index does not match the saved report.",
        500,
      );
    }
  } catch (err) {
    if (err?.code !== "ENOENT") {
      if (err?.code === "INDEX_UNAVAILABLE") throw err;
      throw workerError(
        "INDEX_UNAVAILABLE",
        "Saved report could not be verified.",
        500,
      );
    }
  }

  return { meta, metaStat, ndjsonFile };
}

function hydrateIndexRow(raw) {
  if (
    !isPlainObject(raw) ||
    typeof raw.p !== "string" ||
    !raw.p ||
    typeof raw.k !== "string"
  ) {
    throw workerError(
      "INDEX_UNAVAILABLE",
      "Inventory index contains a malformed record.",
      500,
    );
  }
  const bytes =
    raw.b === null
      ? null
      : Number.isSafeInteger(raw.b) && raw.b >= 0
        ? raw.b
        : null;
  const measuredAt = isValidIsoDate(raw.m) ? raw.m : null;
  return {
    path: raw.p,
    bytes,
    fileCount:
      Number.isSafeInteger(raw.f) && raw.f >= 0 ? raw.f : 0,
    complete: Boolean(raw.c),
    estimated: Boolean(raw.e),
    measuredAt,
    hasGitFile: Boolean(raw.g),
    directoryCount:
      Number.isSafeInteger(raw.d) && raw.d >= 0 ? raw.d : 1,
    sizeEvidence: {
      kind: raw.k,
      logicalBytes: bytes,
      measuredAt: bytes === null ? null : measuredAt,
    },
  };
}

export async function* streamIndexRecords(
  ndjsonFile,
  { expectedCount, chunkBytes = DEFAULT_CHUNK_BYTES, signal } = {},
) {
  const handle = await open(ndjsonFile, "r");
  let count = 0;
  let stoppedEarly = false;
  try {
    const buffer = Buffer.allocUnsafe(chunkBytes);
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let leftover = "";

    const parseLine = (line) => {
      if (!line) return null;
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch {
        throw workerError(
          "INDEX_UNAVAILABLE",
          "Inventory index contains corrupt NDJSON.",
          500,
        );
      }
      count += 1;
      return parsed;
    };

    while (true) {
      if (signal?.aborted) {
        stoppedEarly = true;
        throw workerError("ABORTED", "Index query aborted.", 409);
      }
      const { bytesRead } = await handle.read(buffer, 0, chunkBytes, null);
      if (!bytesRead) break;
      leftover += decoder.decode(buffer.subarray(0, bytesRead), { stream: true });
      let start = 0;
      let nl;
      while ((nl = leftover.indexOf("\n", start)) >= 0) {
        const line = leftover.slice(start, nl).replace(/\r$/, "");
        start = nl + 1;
        const parsed = parseLine(line);
        if (parsed) {
          const res = yield parsed;
          if (res === false) {
            stoppedEarly = true;
            return;
          }
        }
      }
      leftover = leftover.slice(start);
      if (leftover.length > DIR_MAX_CHARS) {
        throw workerError(
          "INDEX_UNAVAILABLE",
          "Inventory index record exceeds maximum line length.",
          500,
        );
      }
    }

    leftover += decoder.decode();
    if (leftover.trim()) {
      const parsed = parseLine(leftover.replace(/\r$/, ""));
      if (parsed) {
        yield parsed;
      }
    }

    if (
      !stoppedEarly &&
      expectedCount !== undefined &&
      count !== expectedCount
    ) {
      throw workerError(
        "INDEX_UNAVAILABLE",
        "Inventory index record count does not match metadata.",
        500,
      );
    }
  } catch (err) {
    if (err?.code === "INDEX_UNAVAILABLE" || err?.code === "ABORTED") throw err;
    throw workerError(
      "INDEX_UNAVAILABLE",
      err?.message || "Inventory index could not be read.",
      500,
    );
  } finally {
    await handle.close().catch(() => {});
  }
}

function compareBestFirst(a, b) {
  const ab = a.b ?? -1;
  const bb = b.b ?? -1;
  if (ab !== bb) return bb - ab;
  return a.p < b.p ? -1 : a.p > b.p ? 1 : 0;
}

class BoundedBestMinHeap {
  constructor(limit) {
    this.limit = limit;
    this.items = [];
  }

  push(item) {
    if (this.limit <= 0) return;
    if (this.items.length < this.limit) {
      this.items.push(item);
      this._siftUp(this.items.length - 1);
      return;
    }
    // Root is the worst item currently retained. Replace if incoming item is strictly better.
    if (compareBestFirst(item, this.items[0]) < 0) {
      this.items[0] = item;
      this._siftDown(0);
    }
  }

  _siftUp(idx) {
    while (idx > 0) {
      const parent = (idx - 1) >> 1;
      // Keep the WORST item at root (largest compareBestFirst score).
      if (compareBestFirst(this.items[idx], this.items[parent]) > 0) {
        const tmp = this.items[idx];
        this.items[idx] = this.items[parent];
        this.items[parent] = tmp;
        idx = parent;
      } else {
        break;
      }
    }
  }

  _siftDown(idx) {
    const n = this.items.length;
    while (true) {
      let worst = idx;
      const left = idx * 2 + 1;
      const right = left + 1;
      if (
        left < n &&
        compareBestFirst(this.items[left], this.items[worst]) > 0
      ) {
        worst = left;
      }
      if (
        right < n &&
        compareBestFirst(this.items[right], this.items[worst]) > 0
      ) {
        worst = right;
      }
      if (worst === idx) break;
      const tmp = this.items[idx];
      this.items[idx] = this.items[worst];
      this.items[worst] = tmp;
      idx = worst;
    }
  }

  toSortedArray() {
    return [...this.items].sort(compareBestFirst);
  }
}

function isExcludedPath(dirPath, { absExclusions, nameExclusions, skipCloud, caseInsensitive }) {
  const parts = dirPath.split(/[\\/]+/).filter(Boolean);
  for (let i = 0; i < parts.length; i++) {
    const lower = parts[i].toLowerCase();
    if (lower === ".git") return true;
    if (skipCloud && /^onedrive/i.test(lower)) return true;
    if (nameExclusions.has(lower)) return true;
  }
  for (let i = 0; i < absExclusions.length; i++) {
    if (isPathWithin(dirPath, absExclusions[i], caseInsensitive)) return true;
  }
  return false;
}

export async function runIndexQuery({
  dataDir,
  scanId,
  queryType,
  roots = [],
  routineId,
  generatedNames,
  paths = [],
  minimumBytes = 0,
  maxDirectories = 10000,
  exclusions = [],
  skipCloud = true,
  targetPath,
  chunkBytes = DEFAULT_CHUNK_BYTES,
  signal,
} = {}) {
  const { meta, ndjsonFile } = await validateAndReadIndexMeta(dataDir, scanId);
  const caseInsensitive =
    process.platform === "win32" || /^[a-z]:/i.test(meta.root);

  if (queryType === "project-scopes") {
    const normalizedRoots = Array.isArray(roots)
      ? roots.filter((r) => typeof r === "string" && r)
      : [];
    const nameSet = Array.isArray(generatedNames)
      ? new Set(generatedNames.map((n) => String(n).toLowerCase()))
      : GENERATED_NAMES;
    const rows = [];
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
      if (
        !normalizedRoots.some((root) =>
          isPathWithin(raw.p, root, caseInsensitive),
        )
      ) {
        continue;
      }
      const match =
        routineId === "linked-worktrees"
          ? raw.g === true
          : nameSet.has(pathBasename(raw.p).toLowerCase());
      if (match) {
        rows.push(hydrateIndexRow(raw));
      }
    }
    return { indexMeta: meta, rows };
  }

  if (queryType === "lookup-paths") {
    const targetKeys = new Set(
      (Array.isArray(paths) ? paths : [])
        .filter((p) => typeof p === "string" && p)
        .map((p) => pathKey(path.resolve(p), caseInsensitive)),
    );
    const matched = new Map();
    if (targetKeys.size > 0) {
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
        const k = pathKey(raw.p, caseInsensitive);
        if (targetKeys.has(k)) {
          matched.set(k, hydrateIndexRow(raw));
        }
      }
    }
    return { indexMeta: meta, rows: [...matched.values()] };
  }

  if (queryType === "ignored-candidates") {
    if (!Number.isSafeInteger(minimumBytes) || minimumBytes < 0) {
      throw workerError(
        "INVALID_REQUEST",
        "Choose a valid folder size threshold.",
        400,
      );
    }
    if (!Number.isSafeInteger(maxDirectories) || maxDirectories < 0) {
      throw workerError(
        "INVALID_REQUEST",
        "Choose a valid maximum directory count.",
        400,
      );
    }
    const absExclusions = [];
    const nameExclusions = new Set();
    for (const entry of Array.isArray(exclusions) ? exclusions : []) {
      if (typeof entry !== "string" || !entry.trim()) continue;
      const trimmed = entry.trim();
      if (path.isAbsolute(trimmed)) absExclusions.push(trimmed);
      else nameExclusions.add(trimmed.toLowerCase());
    }

    const heap = new BoundedBestMinHeap(maxDirectories);
    let totalCandidateCount = 0;

    for await (const raw of streamIndexRecords(ndjsonFile, {
      expectedCount: meta.recordCount,
      chunkBytes,
      signal,
    })) {
      if (typeof raw?.p !== "string" || !raw.p || typeof raw?.k !== "string") {
        throw workerError(
          "INDEX_UNAVAILABLE",
          "Inventory index contains a malformed record.",
          500,
        );
      }
      if (!isPathWithin(raw.p, meta.root, caseInsensitive)) continue;
      if (
        isExcludedPath(raw.p, {
          absExclusions,
          nameExclusions,
          skipCloud: skipCloud !== false,
          caseInsensitive,
        })
      ) {
        continue;
      }
      const eligible =
        raw.k === "measured"
          ? Number.isSafeInteger(raw.b) && raw.b > minimumBytes
          : true;
      if (!eligible) continue;
      totalCandidateCount += 1;
      heap.push({
        p: raw.p,
        b:
          raw.b === null
            ? null
            : Number.isSafeInteger(raw.b) && raw.b >= 0
              ? raw.b
              : null,
        f: Number.isSafeInteger(raw.f) && raw.f >= 0 ? raw.f : 0,
        c: Boolean(raw.c),
        e: Boolean(raw.e),
        m: isValidIsoDate(raw.m) ? raw.m : null,
        g: Boolean(raw.g),
        d: Number.isSafeInteger(raw.d) && raw.d >= 0 ? raw.d : 1,
        k: raw.k,
      });
    }

    const candidates = heap.toSortedArray().map(hydrateIndexRow);
    return {
      indexMeta: meta,
      candidates,
      totalCandidateCount,
      truncated: totalCandidateCount > candidates.length,
    };
  }

  if (queryType === "lookup-directory" || queryType === "lookup-path") {
    if (typeof targetPath !== "string" || !targetPath) {
      throw workerError("INVALID_REQUEST", "Target path is required.", 400);
    }
    const targetKey = pathKey(path.resolve(targetPath), caseInsensitive);
    const rootKey = pathKey(meta.root, caseInsensitive);
    let foundRow = null;
    const iter = streamIndexRecords(ndjsonFile, {
      expectedCount: meta.recordCount,
      chunkBytes,
      signal,
    });
    for await (const raw of iter) {
      if (typeof raw?.p !== "string" || !raw.p) {
        throw workerError(
          "INDEX_UNAVAILABLE",
          "Inventory index contains a malformed record.",
          500,
        );
      }
      if (pathKey(raw.p, caseInsensitive) === targetKey) {
        foundRow = hydrateIndexRow(raw);
        await iter.return?.();
        break;
      }
    }
    return {
      indexMeta: meta,
      found: Boolean(foundRow),
      matchesRoot: targetKey === rootKey,
      directory: foundRow,
    };
  }

  throw workerError(
    "INVALID_REQUEST",
    `Unsupported index query type: ${String(queryType)}`,
    400,
  );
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

  const request = await new Promise((resolve, reject) => {
    let buf = "";
    let resolved = false;
    const onData = (chunk) => {
      buf += chunk.toString("utf8");
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).replace(/\r$/, "");
        buf = buf.slice(nl + 1);
        if (!line.trim()) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch (err) {
          if (!resolved) {
            resolved = true;
            reject(workerError("INVALID_REQUEST", "Invalid worker command.", 400));
          }
          return;
        }
        if (msg.type === "abort") {
          controller.abort();
          continue;
        }
        if (!resolved) {
          resolved = true;
          resolve(msg);
        }
      }
    };
    const onEnd = () => {
      if (!resolved) {
        resolved = true;
        reject(workerError("INVALID_REQUEST", "No command received.", 400));
      }
    };
    process.stdin.on("data", onData);
    process.stdin.once("end", onEnd);
  }).catch(async (err) => {
    await writeStdoutFrame({
      type: "error",
      code: err?.code || "INDEX_UNAVAILABLE",
      status: err?.status || 500,
      error: err?.message || "Index worker failed.",
    });
    return null;
  });

  if (!request) return;

  try {
    let result;
    if (request.mode === "import") {
      result = await streamImportScanReport({
        dataDir: request.dataDir,
        scanId: request.scanId,
        filePath: request.filePath,
        chunkBytes: request.chunkBytes,
        signal: controller.signal,
      });
    } else if (request.mode === "query") {
      result = await runIndexQuery({
        dataDir: request.dataDir,
        scanId: request.scanId,
        queryType: request.queryType,
        roots: request.roots,
        routineId: request.routineId,
        generatedNames: request.generatedNames,
        paths: request.paths,
        minimumBytes: request.minimumBytes,
        maxDirectories: request.maxDirectories,
        exclusions: request.exclusions,
        skipCloud: request.skipCloud,
        targetPath: request.targetPath,
        chunkBytes: request.chunkBytes,
        signal: controller.signal,
      });
    } else {
      throw workerError(
        "INVALID_REQUEST",
        `Unknown worker mode: ${String(request.mode)}`,
        400,
      );
    }
    await writeStdoutFrame({ id: request.id, type: "done", result });
  } catch (err) {
    await writeStdoutFrame({
      id: request.id,
      type: "error",
      code: err?.code || "INDEX_UNAVAILABLE",
      status: err?.status || 500,
      error: err?.message || "Index worker failed.",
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
