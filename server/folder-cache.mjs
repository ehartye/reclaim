import { createHash, randomUUID } from "node:crypto";
import { open, mkdir, rename, rm } from "node:fs/promises";
import path from "node:path";
import { latestChange } from "../shared/cleanup-changes.ts";
import { isValidIsoDate } from "../shared/inventory-evidence.ts";

export const FOLDER_CACHE_LIMITS = Object.freeze({
  maxBytes: 8 * 1024 * 1024,
  maxRecords: 25000,
});
export const FOLDER_CACHE_MAX_AGE_MS = 86_400_000;
export const FOLDER_CACHE_META = Symbol("reclaim.folderCacheMeta");

export function getFolderCacheMeta(cache) {
  return cache && typeof cache === "object"
    ? cache[FOLDER_CACHE_META] || null
    : null;
}

function attachMeta(records, meta) {
  Object.defineProperty(records, FOLDER_CACHE_META, {
    value: meta,
    enumerable: false,
    configurable: true,
  });
  return records;
}

function isValidIdentity(value) {
  return typeof value === "string" && value.length > 0 && value.length <= 256;
}

export function computeFolderPolicyKey(options) {
  const root =
    typeof options?.root === "string" && options.root
      ? path.resolve(options.root)
      : "";
  const exclusions = [...(options?.exclusions || [])]
    .filter((e) => typeof e === "string" && e.trim())
    .map((e) =>
      path.isAbsolute(e) ? path.resolve(e) : e.trim().replace(/[\\/]+$/, ""),
    )
    .sort();
  const skipCloud = options?.skipCloud !== false;
  return createHash("sha256")
    .update(JSON.stringify({ root, exclusions, skipCloud }))
    .digest("hex");
}

export function normalizeCleanupChanges(cleanupChanges) {
  if (!Array.isArray(cleanupChanges)) return [];
  return cleanupChanges
    .filter((r) => r && typeof r.path === "string" && r.path)
    .map((r) => ({
      path: r.path,
      changedAt:
        typeof r.changedAt === "number" && Number.isFinite(r.changedAt)
          ? r.changedAt
          : Date.parse(r.completedAt || r.startedAt || ""),
    }))
    .filter((r) => Number.isFinite(r.changedAt) && r.changedAt > 0);
}

// Limits apply before reading/serializing. A smaller cache only costs future recounts.
async function readBoundedJson(file) {
  const handle = await open(file, "r");
  try {
    if ((await handle.stat()).size > FOLDER_CACHE_LIMITS.maxBytes)
      throw new Error("Cache exceeds budget");
    const buffer = Buffer.alloc(FOLDER_CACHE_LIMITS.maxBytes + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(
        buffer,
        length,
        buffer.length - length,
        null,
      );
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length > FOLDER_CACHE_LIMITS.maxBytes)
      throw new Error("Cache exceeds budget");
    return JSON.parse(buffer.toString("utf8", 0, length));
  } finally {
    await handle.close();
  }
}

function compactRecord(row, fallbackDate) {
  if (
    !row ||
    row.complete !== true ||
    row.estimated ||
    typeof row.path !== "string" ||
    !row.path ||
    row.path.length > 32768
  )
    return null;
  if (
    ![
      row.bytes,
      row.fileCount,
      row.directoryCount,
      row.stamp,
      row.birthStamp,
    ].every(Number.isSafeInteger) ||
    row.bytes < 0 ||
    row.fileCount < 0 ||
    row.directoryCount < 1
  )
    return null;
  const measuredAt = row.measuredAt || fallbackDate;
  if (
    typeof measuredAt !== "string" ||
    measuredAt.length > 64 ||
    !isValidIsoDate(measuredAt)
  )
    return null;
  return {
    path: row.path,
    bytes: row.bytes,
    fileCount: row.fileCount,
    directoryCount: row.directoryCount,
    stamp: row.stamp,
    birthStamp: row.birthStamp,
    measuredAt,
    hasGitFile: row.hasGitFile === true,
    complete: true,
    estimated: false,
  };
}

export function encodeFolderCache(
  previous,
  result,
  limits = FOLDER_CACHE_LIMITS,
) {
  const maxBytes = limits?.maxBytes ?? FOLDER_CACHE_LIMITS.maxBytes;
  const maxRecords = limits?.maxRecords ?? FOLDER_CACHE_LIMITS.maxRecords;
  const options = limits?.options || result?.options;
  const policyKey = isValidIdentity(limits?.policyKey)
    ? limits.policyKey
    : isValidIdentity(result?.policyKey)
      ? result.policyKey
      : options
        ? computeFolderPolicyKey(options)
        : "";
  const volumeId = isValidIdentity(result?.volumeId)
    ? result.volumeId
    : isValidIdentity(limits?.volumeId)
      ? limits.volumeId
      : isValidIdentity(options?.volumeId)
        ? options.volumeId
        : null;
  const rootDirId = isValidIdentity(result?.rootDirId)
    ? result.rootDirId
    : isValidIdentity(limits?.rootDirId)
      ? limits.rootDirId
      : isValidIdentity(options?.rootDirId)
        ? options.rootDirId
        : null;

  const prefix =
    JSON.stringify({
      version: 2,
      policyKey,
      volumeId,
      rootDirId,
    }).slice(0, -1) + ',"records":[';

  if (
    !Number.isSafeInteger(maxBytes) ||
    maxBytes < Buffer.byteLength(prefix) + 2 ||
    maxBytes > FOLDER_CACHE_LIMITS.maxBytes ||
    !Number.isSafeInteger(maxRecords) ||
    maxRecords < 0 ||
    maxRecords > FOLDER_CACHE_LIMITS.maxRecords
  )
    throw new Error("Invalid cache budget");

  const previousList = Array.isArray(previous)
    ? previous
    : Array.isArray(previous?.records)
      ? previous.records
      : [];
  const previousMeta = Array.isArray(previous)
    ? getFolderCacheMeta(previous)
    : previous && typeof previous === "object"
      ? previous
      : null;

  const previousCompatible =
    !previousMeta ||
    ((previousMeta.version === undefined || previousMeta.version === 2) &&
      (!previousMeta.policyKey ||
        !policyKey ||
        previousMeta.policyKey === policyKey) &&
      (!previousMeta.volumeId ||
        !volumeId ||
        previousMeta.volumeId === volumeId) &&
      (!previousMeta.rootDirId ||
        !rootDirId ||
        previousMeta.rootDirId === rootDirId));

  const remaining = new Map();
  if (previousCompatible) {
    for (const row of previousList.slice(0, maxRecords)) {
      const record = compactRecord(row);
      if (record) remaining.set(record.path, record);
    }
  }

  const chunks = [];
  let bytes = Buffer.byteLength(prefix) + 2;
  const append = (record) => {
    if (!record || chunks.length >= maxRecords) return;
    const json = JSON.stringify(record);
    const size = Buffer.byteLength(json) + (chunks.length ? 1 : 0);
    if (bytes + size > maxBytes) return;
    chunks.push(json);
    bytes += size;
  };
  for (const row of result.directories) {
    // Still process invalidation after the output budget is full.
    if (!row.complete || !row.estimated) remaining.delete(row.path);
    if (!row.estimated && chunks.length < maxRecords)
      append(compactRecord(row, result.startedAt));
  }
  for (const row of remaining.values()) append(row);
  return prefix + chunks.join(",") + "]}";
}

function cachePath(dataDir, options) {
  return path.join(
    dataDir,
    "intelligence",
    "folders-" + computeFolderPolicyKey(options) + ".json",
  );
}

export async function loadFolderCache(
  dataDir,
  options,
  { cleanupChanges, now } = {},
) {
  const policyKey = computeFolderPolicyKey(options);
  const nowMs =
    now === undefined
      ? Date.now()
      : typeof now === "number"
        ? now
        : typeof now === "string"
          ? Date.parse(now)
          : NaN;
  if (!Number.isFinite(nowMs)) {
    return attachMeta([], {
      status: "rejected",
      reason:
        "Folder cache not reused: reference clock is invalid; recounted freshly.",
      policyKey,
    });
  }

  let data;
  try {
    data = await readBoundedJson(cachePath(dataDir, options));
  } catch (error) {
    if (error.code === "ENOENT") {
      return attachMeta([], { status: "missing", policyKey });
    }
    return attachMeta([], {
      status: "rejected",
      reason:
        error.message === "Cache exceeds budget"
          ? "Folder cache not reused: saved cache exceeded the 8 MiB budget; recounted freshly."
          : "Folder cache not reused: saved cache could not be read; recounted freshly.",
      policyKey,
    });
  }

  if (!data || typeof data !== "object") {
    return attachMeta([], {
      status: "rejected",
      reason:
        "Folder cache not reused: saved cache format was invalid; recounted freshly.",
      policyKey,
    });
  }
  if (data.version === 1) {
    return attachMeta([], {
      status: "rejected",
      reason:
        "Folder cache not reused: legacy v1 cache lacks volume and root directory identity; recounted freshly.",
      policyKey,
    });
  }
  if (data.version !== 2) {
    return attachMeta([], {
      status: "rejected",
      reason:
        "Folder cache not reused: unsupported cache version; recounted freshly.",
      policyKey,
    });
  }
  if (!isValidIdentity(data.volumeId) || !isValidIdentity(data.rootDirId)) {
    return attachMeta([], {
      status: "rejected",
      reason:
        "Folder cache not reused: saved cache is missing volume or root directory identity; recounted freshly.",
      policyKey,
    });
  }
  if (data.policyKey !== policyKey) {
    return attachMeta([], {
      status: "rejected",
      reason:
        "Folder cache not reused: scan root or exclusion settings changed; recounted freshly.",
      policyKey,
    });
  }
  if (
    (options?.volumeId !== undefined || options?.rootDirId !== undefined) &&
    (!isValidIdentity(options?.volumeId) ||
      !isValidIdentity(options?.rootDirId) ||
      data.volumeId !== options.volumeId ||
      data.rootDirId !== options.rootDirId)
  ) {
    return attachMeta([], {
      status: "rejected",
      reason:
        "Folder cache not reused: volume or root directory identity changed; recounted freshly.",
      policyKey,
    });
  }
  if (!Array.isArray(data.records)) {
    return attachMeta([], {
      status: "rejected",
      reason:
        "Folder cache not reused: saved cache records were invalid; recounted freshly.",
      policyKey,
    });
  }

  let changes;
  if (cleanupChanges !== undefined) {
    changes = normalizeCleanupChanges(cleanupChanges);
  } else {
    try {
      const state = await readBoundedJson(path.join(dataDir, "state.json"));
      changes = normalizeCleanupChanges(state?.cleanups);
    } catch (error) {
      if (error.code === "ENOENT") {
        changes = [];
      } else {
        return attachMeta([], {
          status: "rejected",
          reason:
            "Folder cache not reused: cleanup state could not be read; recounted freshly.",
          policyKey,
        });
      }
    }
  }

  const rejections = {
    invalidRecord: 0,
    futureDate: 0,
    expired: 0,
    cleanupInvalidated: 0,
  };
  const valid = [];
  for (const raw of data.records.slice(0, FOLDER_CACHE_LIMITS.maxRecords)) {
    const record = compactRecord(raw);
    if (!record) {
      rejections.invalidRecord += 1;
      continue;
    }
    const measuredMs = Date.parse(record.measuredAt);
    if (measuredMs > nowMs) {
      rejections.futureDate += 1;
      continue;
    }
    if (nowMs - measuredMs > FOLDER_CACHE_MAX_AGE_MS) {
      rejections.expired += 1;
      continue;
    }
    if (!(latestChange(record.path, changes) < measuredMs)) {
      rejections.cleanupInvalidated += 1;
      continue;
    }
    valid.push(record);
  }

  return attachMeta(valid, {
    status: "loaded",
    version: 2,
    policyKey,
    volumeId: data.volumeId,
    rootDirId: data.rootDirId,
    rejections,
  });
}

export async function saveFolderCache(dataDir, options, previous, result) {
  const encoded = encodeFolderCache(previous, result, {
    ...FOLDER_CACHE_LIMITS,
    options,
  });
  const file = cachePath(dataDir, options);
  await mkdir(path.dirname(file), { recursive: true });
  const temporary = file + "." + randomUUID() + ".tmp";
  try {
    const handle = await open(temporary, "wx");
    try {
      await handle.writeFile(encoded, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
}
