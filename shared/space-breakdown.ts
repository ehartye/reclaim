export const SPACE_BREAKDOWN_MAX_BYTES = 50 * 1024; // 51,200 UTF-8 bytes
export const SPACE_BREAKDOWN_TOP_LIMIT = 15;

export type SpaceBreakdownDirectory = {
  path: string;
  name: string;
  bytes: number;
  fileCount: number;
  complete: boolean;
  estimated: boolean;
  measuredAt: string;
};

export type SpaceBreakdownVolume =
  | {
      available: true;
      driveRoot: string;
      source: "get-volume" | "saved-scan-disk";
      measuredAt: string;
      totalBytes: number;
      freeBytes: number;
      usedBytes: number;
    }
  | {
      available: false;
      driveRoot?: string;
      reason: string;
    };

export type SpaceBreakdownGap =
  | {
      available: true;
      label: "Unaccounted / System / Access-denied";
      unaccountedBytes: number;
      signedDifferenceBytes: number;
      logicalExceedsVolumeUsed: boolean;
      reason: string;
    }
  | {
      available: false;
      label: "Unaccounted / System / Access-denied";
      reason: string;
    };

export type SpaceBreakdown = {
  version: 1;
  scanId: string;
  root: string;
  status: "completed" | "partial" | "cancelled" | "failed" | string;
  startedAt: string;
  completedAt: string;
  generatedAt: string;
  scopeKind: "drive-root" | "subfolder";
  sizeBasis: "logical-file-entries";
  scopeComplete: boolean;
  estimated: boolean;
  totalBytes: number;
  fileCount: number;
  directoryCount: number;
  topDirectories: SpaceBreakdownDirectory[];
  topSumBytes: number;
  otherCountedBytes: number | null;
  volume: SpaceBreakdownVolume;
  gap: SpaceBreakdownGap;
  notices: string[];
  truncated?: boolean;
};

export type DirectoryCandidateInput = {
  path: string;
  bytes: number;
  fileCount?: number;
  complete?: boolean;
  estimated?: boolean;
  measuredAt?: string;
};

const defaultCaseInsensitive = () =>
  typeof process !== "undefined" && process.platform === "win32";

export function pathKey(
  value: string,
  caseInsensitive: boolean = defaultCaseInsensitive(),
): string {
  const raw = String(value || "").trim();
  if (!raw) return "";
  const isDrive = /^[a-z]:/i.test(raw);
  const sep = isDrive || caseInsensitive ? "\\" : "/";
  let norm = raw.replace(/[\\/]+/g, sep);
  if (isDrive) {
    if (/^[a-z]:$/i.test(norm)) norm += "\\";
    else if (!/^[a-z]:\\$/i.test(norm)) norm = norm.replace(/\\+$/, "");
  } else if (norm.length > 1) {
    norm = norm.replace(/[\\/]+$/, "");
  }
  return caseInsensitive ? norm.toLowerCase() : norm;
}

export function isPathWithin(
  targetPath: string,
  parentPath: string,
  caseInsensitive: boolean = defaultCaseInsensitive(),
): boolean {
  const target = pathKey(targetPath, caseInsensitive);
  const parent = pathKey(parentPath, caseInsensitive);
  if (!target || !parent) return false;
  if (target === parent) return true;
  const sep =
    parent.endsWith("\\") || parent.endsWith("/")
      ? ""
      : parent.includes("\\") || /^[a-z]:/i.test(parent)
        ? "\\"
        : "/";
  return target.startsWith(parent + sep);
}

export function pathBasename(value: string): string {
  return value.split(/[\\/]/).filter(Boolean).at(-1) || value;
}

export function selectTopNonOverlappingDirectories(
  directories: readonly DirectoryCandidateInput[],
  scanRoot: string,
  options: {
    limit?: number;
    fallbackMeasuredAt?: string;
    caseInsensitive?: boolean;
  } = {},
): SpaceBreakdownDirectory[] {
  const limit = options.limit ?? SPACE_BREAKDOWN_TOP_LIMIT;
  const fallbackMeasuredAt = options.fallbackMeasuredAt || "";
  const caseInsensitive =
    options.caseInsensitive ??
    (defaultCaseInsensitive() || /^[a-z]:/i.test(scanRoot));
  const rootKey = pathKey(scanRoot, caseInsensitive);
  if (!rootKey || limit <= 0) return [];

  const deduped = new Map<
    string,
    DirectoryCandidateInput & { _key: string }
  >();
  for (const row of directories) {
    if (!row || typeof row.path !== "string") continue;
    if (!Number.isSafeInteger(row.bytes) || row.bytes <= 0) continue;
    const key = pathKey(row.path, caseInsensitive);
    if (!key || key === rootKey) continue;
    if (!isPathWithin(row.path, scanRoot, caseInsensitive)) continue;
    const existing = deduped.get(key);
    if (
      !existing ||
      row.bytes > existing.bytes ||
      (row.bytes === existing.bytes &&
        Boolean(row.complete) &&
        !existing.complete)
    ) {
      deduped.set(key, { ...row, _key: key });
    }
  }

  const sorted = [...deduped.values()].sort((a, b) => {
    if (b.bytes !== a.bytes) return b.bytes - a.bytes;
    if (a._key.length !== b._key.length) return a._key.length - b._key.length;
    return a.path.localeCompare(b.path);
  });

  const selected: SpaceBreakdownDirectory[] = [];
  for (const candidate of sorted) {
    if (selected.length >= limit) break;
    let overlaps = false;
    for (const kept of selected) {
      if (
        isPathWithin(candidate.path, kept.path, caseInsensitive) ||
        isPathWithin(kept.path, candidate.path, caseInsensitive)
      ) {
        overlaps = true;
        break;
      }
    }
    if (overlaps) continue;
    selected.push({
      path: candidate.path,
      name: pathBasename(candidate.path),
      bytes: candidate.bytes,
      fileCount:
        typeof candidate.fileCount === "number" &&
        Number.isSafeInteger(candidate.fileCount) &&
        candidate.fileCount >= 0
          ? candidate.fileCount
          : 0,
      complete: Boolean(candidate.complete),
      estimated: Boolean(candidate.estimated),
      measuredAt:
        typeof candidate.measuredAt === "string" && candidate.measuredAt
          ? candidate.measuredAt
          : fallbackMeasuredAt,
    });
  }
  return selected;
}

const utf8Encoder = new TextEncoder();

export function utf8ByteLength(value: string): number {
  return utf8Encoder.encode(value).length;
}

function truncateText(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  return maxChars > 3 ? value.slice(0, maxChars - 3) + "..." : value.slice(0, maxChars);
}

export function fitSpaceBreakdown(breakdown: SpaceBreakdown): {
  breakdown: SpaceBreakdown;
  json: string;
} {
  const copy: SpaceBreakdown = {
    ...breakdown,
    topDirectories: breakdown.topDirectories.map((d) => ({ ...d })),
    notices: [...breakdown.notices],
  };

  let json = JSON.stringify(copy);
  if (utf8ByteLength(json) < SPACE_BREAKDOWN_MAX_BYTES) {
    return { breakdown: copy, json };
  }

  // Step 1: Trim notices to at most 2 short notices.
  if (copy.notices.length > 0) {
    copy.notices = copy.notices
      .slice(0, 2)
      .map((notice) => truncateText(String(notice), 240));
    json = JSON.stringify(copy);
  }

  // Step 2: Pop trailing topDirectories and recompute totals until < 51,200 bytes.
  while (
    utf8ByteLength(json) >= SPACE_BREAKDOWN_MAX_BYTES &&
    copy.topDirectories.length > 0
  ) {
    copy.topDirectories.pop();
    copy.truncated = true;
    copy.topSumBytes = copy.topDirectories.reduce((sum, d) => sum + d.bytes, 0);
    copy.otherCountedBytes =
      copy.topSumBytes <= copy.totalBytes
        ? copy.totalBytes - copy.topSumBytes
        : null;
    json = JSON.stringify(copy);
  }

  // Fallback if remaining notices or root/reason strings still push over budget.
  if (
    utf8ByteLength(json) >= SPACE_BREAKDOWN_MAX_BYTES &&
    copy.notices.length > 0
  ) {
    copy.notices = [];
    json = JSON.stringify(copy);
  }

  if (utf8ByteLength(json) >= SPACE_BREAKDOWN_MAX_BYTES) {
    throw new Error(
      "Space breakdown exceeds the 50 KB maximum budget even after truncation.",
    );
  }

  return { breakdown: copy, json };
}

export function serializeSpaceBreakdown(breakdown: SpaceBreakdown): string {
  return fitSpaceBreakdown(breakdown).json;
}
