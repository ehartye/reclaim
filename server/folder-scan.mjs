import { lstat, opendir, mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { rollupFolderRows } from "./folder-accounting.mjs";
import {
  computeFolderPolicyKey,
  FOLDER_CACHE_MAX_AGE_MS,
  getFolderCacheMeta,
  normalizeCleanupChanges,
} from "./folder-cache.mjs";
import { latestChange } from "../shared/cleanup-changes.ts";
import {
  classifyOmissionReason,
  emptyOmissionCounters,
  hasAnyOmissions,
  hasPartialOmissions,
  isValidIsoDate,
  MAX_OMISSION_DETAILS,
} from "../shared/inventory-evidence.ts";

function isValidIdentity(value) {
  return typeof value === "string" && value.length > 0 && value.length <= 256;
}

async function* windows(options, signal) {
  const child = spawn(
    "powershell.exe",
    [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      fileURLToPath(new URL("./windows-folder-totals.ps1", import.meta.url)),
    ],
    { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] },
  );
  let failure = "",
    finished = false;
  const cancel = () => child.kill();
  const done = new Promise((resolve) => {
    child.once("error", (e) => {
      failure = e.message;
      resolve(null);
    });
    child.once("close", resolve);
  });
  child.stderr.on("data", (b) => {
    failure = (failure + b.toString()).slice(0, 4000);
  });
  child.stdin.on("error", () => {});
  signal?.addEventListener("abort", cancel, { once: true });
  if (signal?.aborted) cancel();
  child.stdin.end(JSON.stringify(options) + "\n");
  try {
    for await (const line of createInterface({
      input: child.stdout,
      crlfDelay: Infinity,
    })) {
      if (signal?.aborted) break;
      if (!line.trim()) continue;
      const entry = JSON.parse(line);
      if (entry.type === "done") finished = true;
      else yield entry;
    }
    const code = await done;
    if (!signal?.aborted && (code !== 0 || !finished))
      throw new Error(failure || "Folder enumeration did not complete.");
  } finally {
    signal?.removeEventListener("abort", cancel);
    child.kill();
    await done;
  }
}

async function* portable(options, signal) {
  for (let p = options.root; ;) {
    if ((await lstat(p)).isSymbolicLink())
      throw new Error("Choose a real folder without linked ancestors.");
    const next = path.dirname(p);
    if (next === p) break;
    p = next;
  }
  const rootStat = await lstat(options.root, { bigint: true });
  const volumeId =
    rootStat.dev !== undefined && rootStat.dev !== null
      ? String(rootStat.dev)
      : null;
  const rootDirId =
    rootStat.ino !== undefined && rootStat.ino !== null
      ? String(rootStat.ino)
      : null;
  yield { type: "root-identity", volumeId, rootDirId };

  const identityMatches =
    isValidIdentity(volumeId) &&
    isValidIdentity(rootDirId) &&
    isValidIdentity(options.expectedVolumeId) &&
    isValidIdentity(options.expectedRootDirId) &&
    volumeId === options.expectedVolumeId &&
    rootDirId === options.expectedRootDirId;

  const pending = [options.root];
  const cache = identityMatches
    ? new Map((options.folderCache || []).map((r) => [r.path, r]))
    : new Map();
  const blocked = (p) =>
    options.exclusions.some((e) =>
      path.isAbsolute(e)
        ? p === e || p.startsWith(e + path.sep)
        : p.split(path.sep).includes(e),
    ) ||
    (options.skipCloud && p.split(path.sep).some((s) => /^OneDrive/i.test(s)));

  while (pending.length && !signal?.aborted) {
    const dir = pending.pop();
    let directBytes = 0,
      directFiles = 0,
      complete = true,
      childCount = 0,
      hasGitFile = false;
    if (blocked(dir)) {
      yield {
        type: "skip",
        path: dir,
        reason: "Your exclusion or cloud setting",
      };
      continue;
    }
    const stat = await lstat(dir),
      stamp = Math.trunc(stat.mtimeMs),
      birthStamp = Math.trunc(stat.birthtimeMs),
      saved = cache.get(dir);
    if (
      saved &&
      saved.stamp === stamp &&
      saved.birthStamp === birthStamp &&
      saved.bytes <= options.folderMinBytes
    ) {
      yield {
        type: "directory",
        path: dir,
        directBytes: saved.bytes,
        directFiles: saved.fileCount,
        complete: true,
        estimated: true,
        stamp,
        birthStamp,
        childCount: 0,
        hasGitFile: saved.hasGitFile,
        measuredAt: saved.measuredAt,
        cachedDirectories: saved.directoryCount,
      };
      continue;
    }
    yield {
      type: "directory",
      path: dir,
      directBytes,
      directFiles,
      complete: false,
      stamp,
      birthStamp,
      childCount,
      hasGitFile,
    };
    try {
      if ((await lstat(dir)).isSymbolicLink())
        throw new Error("Filesystem link");
      for await (const entry of await opendir(dir)) {
        if (signal?.aborted) {
          complete = false;
          break;
        }
        const p = path.join(dir, entry.name);
        if (blocked(p) || entry.isSymbolicLink()) {
          yield { type: "skip", path: p, reason: "Excluded or linked entry" };
          complete = false;
          continue;
        }
        if (entry.isDirectory()) {
          pending.push(p);
          childCount++;
        } else if (entry.isFile()) {
          try {
            directBytes += (await lstat(p)).size;
            directFiles++;
            if (entry.name === ".git") hasGitFile = true;
          } catch (e) {
            complete = false;
            yield { type: "error", path: p, reason: e.message };
          }
        }
        if (directFiles && directFiles % 1000 === 0)
          yield {
            type: "directory",
            path: dir,
            directBytes,
            directFiles,
            complete: false,
            stamp,
            birthStamp,
            childCount,
            hasGitFile,
          };
      }
    } catch (e) {
      complete = false;
      yield { type: "error", path: dir, reason: e.message };
    }
    yield {
      type: "directory",
      path: dir,
      directBytes,
      directFiles,
      complete,
      stamp,
      birthStamp,
      childCount,
      hasGitFile,
    };
  }
}

export async function scanFolderSizes(
  input,
  {
    signal,
    onProgress = () => {},
    folderCache = [],
    cleanupChanges,
    now,
  } = {},
) {
  const rawMode =
    input.folderScanMode === undefined ? "fresh" : input.folderScanMode;
  if (rawMode !== "fresh" && rawMode !== "cached" && rawMode !== "quick") {
    throw new Error("Choose fresh or cached folder scanning.");
  }
  const options = {
    ...input,
    root: path.resolve(input.root),
    operation: "folder-sizes",
    folderScanMode: rawMode,
    folderMinBytes: input.folderMinBytes ?? 500000000,
    exclusions: (input.exclusions || []).map((e) =>
      path.isAbsolute(e) ? path.resolve(e) : e.replace(/[\\/]+$/, ""),
    ),
  };
  delete options.maxDirectories;

  const isCachedMode = rawMode === "cached" || rawMode === "quick";
  const policyKey = computeFolderPolicyKey(options);
  const nowMs =
    now === undefined
      ? Date.now()
      : typeof now === "number"
        ? now
        : typeof now === "string"
          ? Date.parse(now)
          : NaN;
  const changes = normalizeCleanupChanges(cleanupChanges);
  const cacheNotices = [];
  const pushCacheNotice = (notice) => {
    if (notice && !cacheNotices.includes(notice)) cacheNotices.push(notice);
  };

  let eligible = [];
  let expectedVolumeId = null;
  let expectedRootDirId = null;

  if (isCachedMode) {
    const cacheRecords = Array.isArray(folderCache)
      ? folderCache
      : Array.isArray(folderCache?.records)
        ? folderCache.records
        : [];
    const cacheMeta = Array.isArray(folderCache)
      ? getFolderCacheMeta(folderCache)
      : folderCache && typeof folderCache === "object"
        ? folderCache
        : null;

    if (!Number.isFinite(nowMs)) {
      pushCacheNotice(
        "Folder cache not reused: reference clock is invalid; recounted freshly.",
      );
    } else if (cacheMeta?.status === "missing") {
      // No saved cache file exists yet; healthy fresh count.
    } else if (cacheMeta?.status === "rejected") {
      pushCacheNotice(cacheMeta.reason);
    } else if (!cacheMeta) {
      if (cacheRecords.length > 0) {
        pushCacheNotice(
          "Folder cache not reused: saved cache lacks volume and root directory identity; recounted freshly.",
        );
      }
    } else if (cacheMeta.version !== undefined && cacheMeta.version !== 2) {
      pushCacheNotice(
        "Folder cache not reused: legacy or unsupported cache version; recounted freshly.",
      );
    } else if (
      !isValidIdentity(cacheMeta.volumeId) ||
      !isValidIdentity(cacheMeta.rootDirId)
    ) {
      pushCacheNotice(
        "Folder cache not reused: saved cache is missing volume or root directory identity; recounted freshly.",
      );
    } else if (cacheMeta.policyKey && cacheMeta.policyKey !== policyKey) {
      pushCacheNotice(
        "Folder cache not reused: scan root or exclusion settings changed; recounted freshly.",
      );
    } else {
      expectedVolumeId = cacheMeta.volumeId;
      expectedRootDirId = cacheMeta.rootDirId;
      const metaRejections = cacheMeta.rejections || {};
      let expiredCount = metaRejections.expired || 0;
      let futureDateCount = metaRejections.futureDate || 0;
      let invalidRecordCount = metaRejections.invalidRecord || 0;
      let cleanupInvalidatedCount = metaRejections.cleanupInvalidated || 0;

      eligible = cacheRecords.filter((r) => {
        if (!r || typeof r !== "object") {
          invalidRecordCount += 1;
          return false;
        }
        if (r.complete !== true || r.estimated) {
          return false;
        }
        if (
          !Number.isSafeInteger(r.bytes) ||
          r.bytes < 0 ||
          !Number.isSafeInteger(r.fileCount) ||
          r.fileCount < 0 ||
          !Number.isSafeInteger(r.directoryCount) ||
          r.directoryCount <= 0 ||
          !Number.isSafeInteger(r.stamp) ||
          !Number.isSafeInteger(r.birthStamp)
        ) {
          invalidRecordCount += 1;
          return false;
        }
        if (!isValidIsoDate(r.measuredAt)) {
          invalidRecordCount += 1;
          return false;
        }
        const measuredMs = Date.parse(r.measuredAt);
        if (!Number.isFinite(measuredMs) || measuredMs > nowMs) {
          futureDateCount += 1;
          return false;
        }
        if (nowMs - measuredMs > FOLDER_CACHE_MAX_AGE_MS) {
          expiredCount += 1;
          return false;
        }
        if (!(latestChange(r.path, changes) < measuredMs)) {
          cleanupInvalidatedCount += 1;
          return false;
        }
        const relative =
          typeof r.path === "string" ? path.relative(options.root, r.path) : "..";
        if (
          !(
            relative === "" ||
            (!relative.startsWith("..") && !path.isAbsolute(relative))
          )
        ) {
          return false;
        }
        return r.bytes <= options.folderMinBytes;
      });

      if (expiredCount > 0) {
        pushCacheNotice(
          "Folder cache not reused for all entries: some saved branch measurements exceeded the 24-hour age limit and were recounted freshly.",
        );
      }
      if (futureDateCount > 0 || invalidRecordCount > 0) {
        pushCacheNotice(
          "Folder cache not reused for all entries: some saved branch measurements had invalid or future timestamps and were recounted freshly.",
        );
      }
      if (cleanupInvalidatedCount > 0) {
        pushCacheNotice(
          "Folder cache not reused for all entries: some saved branch measurements overlapped a recorded cleanup and were recounted freshly.",
        );
      }
    }
  }

  const info = await lstat(options.root);
  if (!info.isDirectory() || info.isSymbolicLink())
    throw new Error("Choose a regular folder.");

  const result = {
    id: randomUUID(),
    root: options.root,
    name: path.basename(options.root) || options.root,
    status: "running",
    startedAt: new Date().toISOString(),
    completedAt: "",
    durationMs: 0,
    totalBytes: 0,
    fileCount: 0,
    directoryCount: 0,
    directories: [],
    skipped: [],
    errors: [],
    notices: [
      "Folder sizes include all descendant file entries. Hardlinked names can count more than once; these logical totals are not physical deletion savings.",
      "Parent and child matches overlap. Do not add their sizes together.",
    ],
    options,
    volumeId: null,
    rootDirId: null,
    policyKey,
  };

  const dirs = new Map();
  const issues = [];
  const omissions = emptyOmissionCounters();
  const omissionDetails = [];
  const omittedDetailCountRef = { value: 0 };
  const pushOmission = (kind, omissionPath, reason) => {
    omissions[kind] += 1;
    if (omissionDetails.length < MAX_OMISSION_DETAILS) {
      omissionDetails.push({ kind, path: omissionPath, reason });
    } else {
      omittedDetailCountRef.value += 1;
    }
  };

  let cacheDirectory;
  if (process.platform === "win32" && eligible.length) {
    cacheDirectory = await mkdtemp(
      path.join(tmpdir(), "reclaim-folder-cache-"),
    );
    options.cacheFile = path.join(cacheDirectory, "branches.tsv");
    await writeFile(
      options.cacheFile,
      eligible
        .filter((r) => !/[\t\r\n]/.test(r.path))
        .map((r) =>
          [
            r.path,
            r.bytes,
            r.fileCount,
            r.stamp,
            r.birthStamp,
            r.directoryCount,
            r.measuredAt,
            r.hasGitFile ? "1" : "0",
          ].join("\t"),
        )
        .join("\n"),
    );
  }
  const backendOptions = {
    ...options,
    ...(expectedVolumeId ? { expectedVolumeId } : {}),
    ...(expectedRootDirId ? { expectedRootDirId } : {}),
  };

  let incomplete = false,
    lastProgress = 0;
  const emit = () => {
    if (Date.now() - lastProgress < 150) return;
    lastProgress = Date.now();
    onProgress({
      phase: "Counting folder totals",
      current: result.root,
      fileCount: result.fileCount,
      totalBytes: result.totalBytes,
      directoryCount: dirs.size,
    });
  };
  if (!signal?.aborted)
    try {
      for await (const entry of process.platform === "win32"
        ? windows(backendOptions, signal)
        : portable({ ...backendOptions, folderCache: eligible }, signal)) {
        if (entry.type === "root-identity") {
          result.volumeId = isValidIdentity(entry.volumeId)
            ? entry.volumeId
            : null;
          result.rootDirId = isValidIdentity(entry.rootDirId)
            ? entry.rootDirId
            : null;
          if (isCachedMode && expectedVolumeId && expectedRootDirId) {
            if (!result.volumeId || !result.rootDirId) {
              pushCacheNotice(
                "Folder cache not reused: volume or root directory identity is unavailable on this filesystem; recounted freshly.",
              );
            } else if (
              result.volumeId !== expectedVolumeId ||
              result.rootDirId !== expectedRootDirId
            ) {
              pushCacheNotice(
                "Folder cache not reused: volume or root directory identity changed; recounted freshly.",
              );
            }
          }
          continue;
        }
        if (entry.type === "directory") {
          if (
            !Number.isSafeInteger(entry.directBytes) ||
            entry.directBytes < 0 ||
            !Number.isSafeInteger(entry.directFiles) ||
            entry.directFiles < 0
          )
            throw new Error(
              "Folder metadata exceeds supported numeric precision.",
            );
          const previous = dirs.get(entry.path);
          result.totalBytes += entry.directBytes - (previous?.directBytes || 0);
          result.fileCount += entry.directFiles - (previous?.directFiles || 0);
          dirs.set(entry.path, {
            ...entry,
            bytes: entry.directBytes,
            fileCount: entry.directFiles,
          });
        } else {
          incomplete = true;
          if (entry.type === "limit") {
            result.notices.push(entry.reason);
            const kind = classifyOmissionReason(entry.reason, "notice");
            issues.push({ path: entry.path || options.root, kind });
            pushOmission(kind, entry.path || options.root, entry.reason);
          } else {
            const source = entry.type === "skip" ? "skip" : "error";
            const kind = classifyOmissionReason(entry.reason, source);
            issues.push({ path: entry.path, kind });
            pushOmission(kind, entry.path, entry.reason);
            const list =
              entry.type === "skip" ? result.skipped : result.errors;
            if (list.length < 1000)
              list.push({ path: entry.path, reason: entry.reason });
          }
        }
        emit();
        if (signal?.aborted) break;
      }
    } catch (e) {
      incomplete = true;
      if (result.errors.length < 1000)
        result.errors.push({ path: options.root, reason: e.message });
      const kind = classifyOmissionReason(e.message, "error");
      issues.push({ path: options.root, kind });
      pushOmission(kind, options.root, e.message);
    }
  if (cacheDirectory)
    await rm(cacheDirectory, { recursive: true, force: true });
  delete options.cacheFile;

  result.completedAt = new Date().toISOString();
  result.durationMs = Math.max(
    0,
    Date.parse(result.completedAt) - Date.parse(result.startedAt),
  );
  incomplete = rollupFolderRows(dirs, issues, result.completedAt) || incomplete;
  result.directories = [...dirs.values()].map((d) => {
    const measuredAt = d.measuredAt || result.completedAt;
    const sizeEvidence = d.sizeEvidence
      ? {
          ...d.sizeEvidence,
          measuredAt:
            d.sizeEvidence.logicalBytes === null ? null : measuredAt,
        }
      : {
          kind: d.estimated
            ? "cached"
            : d.complete === true
              ? "measured"
              : "lower-bound",
          logicalBytes: d.bytes,
          measuredAt,
        };
    return {
      path: d.path,
      bytes: d.bytes,
      fileCount: d.fileCount,
      complete: d.complete,
      estimated: Boolean(d.estimated),
      stamp: d.stamp,
      birthStamp: d.birthStamp,
      hasGitFile: Boolean(d.hasGitFile),
      directoryCount: d.directoryCount,
      measuredAt,
      sizeEvidence,
    };
  });
  result.directoryCount = dirs.size;
  result.status = signal?.aborted
    ? "cancelled"
    : incomplete
      ? "partial"
      : "completed";
  result.folderSizing = {
    accountingVersion: 2,
    minimumBytes: options.folderMinBytes,
    basis: "logical-file-entries",
    scopeComplete: result.status === "completed",
    matchingCount: result.directories.filter(
      (d) => d.bytes > options.folderMinBytes,
    ).length,
    estimated: [...dirs.values()].some((d) => d.cachedDirectories > 0),
    cachedBranchCount: [...dirs.values()].filter((d) => d.cachedDirectories > 0)
      .length,
    prunedDirectoryCount: [...dirs.values()].reduce(
      (n, d) => n + (d.cachedDirectories || 0),
      0,
    ),
    visitedDirectoryCount: [...dirs.values()].filter(
      (d) => !d.cachedDirectories,
    ).length,
    freshFileCount: [...dirs.values()]
      .filter((d) => !d.cachedDirectories)
      .reduce((n, d) => n + d.directFiles, 0),
  };

  if (result.folderSizing.estimated) {
    result.folderSizing.cacheDate = new Date(
      [...dirs.values()].reduce(
        (oldest, d) =>
          d.cachedDirectories
            ? Math.min(oldest, Date.parse(d.measuredAt))
            : oldest,
        Infinity,
      ),
    ).toISOString();
    result.folderSizing.scopeComplete = false;
    if (result.status !== "cancelled") result.status = "partial";
    const limitedCount =
      result.folderSizing.cachedBranchCount > 0
        ? result.folderSizing.cachedBranchCount
        : 1;
    omissions.limited += limitedCount;
    if (omissionDetails.length < MAX_OMISSION_DETAILS) {
      omissionDetails.push({
        kind: "limited",
        path: options.root,
        reason: "Cached branch pruning omitted descendant inspection.",
      });
    } else {
      omittedDetailCountRef.value += 1;
    }
    result.notices.push(
      "Cached estimate reused dated small-branch totals and skipped their children. Descendants may have changed without changing this folder timestamp; use Fresh to recount every branch. Mixed totals are estimates, not lower bounds.",
    );
  }

  if (signal?.aborted && omissions.limited === 0) {
    pushOmission("limited", options.root, "Scan stopped before finishing.");
  }

  if (result.status !== "completed" && !result.folderSizing.estimated)
    result.notices.push(
      "Coverage is incomplete; folder totals are lower bounds for the entries counted. Unseen matches may remain.",
    );

  for (const notice of cacheNotices) {
    result.notices.push(notice);
  }

  const lifecycle = signal?.aborted ? "cancelled" : "completed";
  const coverageStatus =
    hasPartialOmissions(omissions) ||
    signal?.aborted ||
    result.folderSizing.estimated
      ? "partial"
      : "complete";
  const freshnessMeasuredAt = result.folderSizing.estimated
    ? result.folderSizing.cacheDate
    : result.completedAt;
  const freshnessKind = result.folderSizing.estimated
    ? result.folderSizing.freshFileCount > 0 ||
      result.folderSizing.visitedDirectoryCount > 0
      ? "mixed"
      : "cached"
    : "fresh";

  result.lifecycle = lifecycle;
  result.coverage = {
    status: coverageStatus,
    omissions,
    details: omissionDetails,
    omittedDetailCount: omittedDetailCountRef.value,
  };
  result.freshness = {
    kind: freshnessKind,
    measuredAt: freshnessMeasuredAt,
    sourceInventoryAt: result.completedAt,
    checkedAt: null,
  };
  result.sizeEvidence = {
    kind: result.folderSizing.estimated
      ? "cached"
      : coverageStatus === "complete" &&
          !hasAnyOmissions(omissions) &&
          result.status === "completed"
        ? "measured"
        : "lower-bound",
    logicalBytes: result.totalBytes,
    measuredAt: freshnessMeasuredAt,
  };

  return result;
}

export async function inspectFolderFiles({
  root,
  exclusions = [],
  skipCloud = true,
  offset = 0,
  limit = 100,
}) {
  root = path.resolve(root);
  exclusions = exclusions.map((e) =>
    path.isAbsolute(e) ? path.resolve(e) : e.replace(/[\\/]+$/, ""),
  );
  if (
    exclusions.some((e) =>
      path.isAbsolute(e)
        ? root === e || root.startsWith(e + path.sep)
        : root.split(path.sep).includes(e),
    )
  )
    throw new Error("Your exclusion blocks this folder.");
  if (skipCloud && root.split(path.sep).some((s) => /^OneDrive/i.test(s)))
    throw new Error("Cloud folder excluded.");
  const files = [],
    notices = [];
  const signal = AbortSignal.timeout(15000);
  let nextOffset = null;
  if (process.platform === "win32") {
    for await (const entry of windows(
      {
        root,
        exclusions,
        skipCloud,
        offset,
        limit,
        inspect: true,
      },
      signal,
    )) {
      if (entry.type === "file")
        files.push({
          path: entry.path,
          size: entry.size,
          mtimeMs: entry.mtimeMs,
        });
      else if (entry.type === "page") nextOffset = entry.nextOffset;
      else if (notices.length < 20) notices.push(entry.reason);
    }
  } else {
    for (let p = root; ;) {
      if ((await lstat(p)).isSymbolicLink()) throw new Error("Linked ancestor");
      const next = path.dirname(p);
      if (next === p) break;
      p = next;
    }
    let seen = 0;
    const pending = [root];
    let more = false;
    while (pending.length && !more)
      for await (const entry of await opendir(pending.pop())) {
        if (signal.aborted) throw new Error("File inspection timed out.");
        if (entry.isSymbolicLink()) continue;
        const p = entry.parentPath
          ? path.join(entry.parentPath, entry.name)
          : path.join(root, entry.name);
        if (exclusions.some((e) => e === entry.name || e === p)) continue;
        if (skipCloud && /^OneDrive/i.test(entry.name)) continue;
        if (entry.isDirectory()) {
          pending.push(p);
          continue;
        }
        if (!entry.isFile()) continue;
        if (seen++ < offset) continue;
        if (files.length >= limit) {
          nextOffset = offset + files.length;
          more = true;
          break;
        }
        const stat = await lstat(p);
        files.push({ path: p, size: stat.size, mtimeMs: stat.mtimeMs });
      }
  }
  if (signal.aborted) throw new Error("File inspection timed out.");
  return { path: root, files, nextOffset, notices };
}
