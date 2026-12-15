import { latestChange } from "./cleanup-changes.ts";
import type { RoutineMode, RoutinePreset } from "./routines.ts";

export const ROUTINE_SUMMARIES_MAX_BYTES = 50 * 1024; // 51,200 UTF-8 bytes
export const ROUTINE_SUMMARY_CANDIDATE_LIMIT = 20;
export const ROUTINE_SUMMARY_NOTICE_LIMIT = 5;
export const ROUTINE_SUMMARY_ERROR_SAMPLE_LIMIT = 5;
export const ROUTINE_SUMMARY_ERROR_REASON_MAX_CHARS = 200;

export type PersistedRoutineCandidate = {
  path: string;
  mode: RoutineMode;
  kind?: "generated" | "worktree";
  cleanupSupported: boolean;
  label?: string;
  blockedReason?: string;
  reason: string;
  restore?: string;
  logicalBytes: number | null;
  estimated: boolean;
  complete: boolean;
  recordedAt?: string;
  ageState?: "off" | "unknown" | "possible-old" | "confirmed-old" | "recent";
  hasGuide?: boolean;
};

// Bounded coverage summary: omits unbounded raw coverage.errors[] from persisted state.
export type PersistedRoutineCoverage = {
  complete: boolean;
  candidateCount: number;
  checkedDirectories: number;
  errorCount: number;
  errorSample?: { path: string; reason: string }[]; // capped at <= 5 entries
};

export type PersistedRoutineSummaryValue = {
  candidateCount: number;
  scopeCount: number;
  knownBytes: number | null;
  unknownSizeCount: number;
  estimated: boolean;
  incomplete: boolean;
  coverage: PersistedRoutineCoverage;
  checkedAt: string;
  recordedAt: string[];
};

export type PersistedRoutineSummary = {
  schemaVersion: 1;
  routineId: string;
  policyVersion: number;
  scanId?: string;
  checkedAt: string;
  status: "successful" | "partial";
  parameters: RoutinePreset;
  summary: PersistedRoutineSummaryValue;
  candidates: PersistedRoutineCandidate[]; // capped at <= 20 outermost candidates
  truncatedCandidateCount: number;
  notices: string[];
  invalidated: false;
  persisted: true;
  expired: true;
  preparationDeadline: null;
};

export type InvalidatedRoutineSummary = {
  schemaVersion: 1;
  routineId: string;
  policyVersion: number;
  scanId?: string;
  checkedAt: string;
  invalidated: true;
  invalidatedAt: string;
  invalidatedByPath: string;
  reason: string;
  persisted: true;
  expired: true;
  preparationDeadline: null;
};

export type RoutineSummaryEntry =
  | PersistedRoutineSummary
  | InvalidatedRoutineSummary;

export type RoutineSummaryInvalidation = {
  invalidated: boolean;
  invalidatedAt?: string;
  invalidatedByPath?: string;
  reason?: string;
};

export type CleanupRecordLike = {
  path?: unknown;
  status?: unknown;
  deletedFiles?: unknown;
  deletedBytes?: unknown;
  completedAt?: unknown;
  startedAt?: unknown;
};

export type CleanupChange = {
  path: string;
  changedAt: number;
};

const utf8Encoder = new TextEncoder();

export function utf8ByteLength(value: string): number {
  return utf8Encoder.encode(value).length;
}

export function extractCleanupChanges(
  cleanups: readonly CleanupRecordLike[] | null | undefined,
): CleanupChange[] {
  if (!Array.isArray(cleanups)) return [];
  const changes: CleanupChange[] = [];
  for (const record of cleanups) {
    if (!record || typeof record !== "object") continue;
    if (typeof record.path !== "string" || !record.path.trim()) continue;
    const deletedFiles =
      typeof record.deletedFiles === "number" ? record.deletedFiles : 0;
    const deletedBytes =
      typeof record.deletedBytes === "number" ? record.deletedBytes : 0;
    const changed =
      record.status === "deleted" ||
      (record.status === "partial" && (deletedFiles > 0 || deletedBytes > 0));
    if (!changed) continue;
    const timestamp =
      typeof record.completedAt === "string" && record.completedAt
        ? record.completedAt
        : typeof record.startedAt === "string" && record.startedAt
          ? record.startedAt
          : "";
    const changedAt = timestamp ? Date.parse(timestamp) || 0 : 0;
    changes.push({ path: record.path, changedAt });
  }
  return changes;
}

export function findRoutineSummaryInvalidation(
  entry: RoutineSummaryEntry,
  cleanups: readonly CleanupRecordLike[] | null | undefined,
): RoutineSummaryInvalidation {
  if (entry.invalidated === true) {
    return {
      invalidated: true,
      invalidatedAt: entry.invalidatedAt,
      invalidatedByPath: entry.invalidatedByPath,
      reason: entry.reason,
    };
  }
  const checkedAtMs = Date.parse(entry.checkedAt);
  if (!Number.isFinite(checkedAtMs)) {
    return { invalidated: false };
  }
  const changes = extractCleanupChanges(cleanups);
  if (!changes.length) {
    return { invalidated: false };
  }
  const candidatePaths = Array.isArray(entry.candidates)
    ? entry.candidates.map((c) => c.path)
    : [];
  const rootPaths = Array.isArray(entry.parameters?.roots)
    ? entry.parameters.roots
    : [];
  const targets = [...candidatePaths, ...rootPaths].filter(
    (p): p is string => typeof p === "string" && p.trim().length > 0,
  );

  let latestMatched = 0;
  let matchedCleanupPath = "";
  for (const targetPath of targets) {
    const latest = latestChange(targetPath, changes);
    if (latest > checkedAtMs && latest > latestMatched) {
      latestMatched = latest;
      const matched = changes.find(
        (change) =>
          change.changedAt === latest &&
          latestChange(targetPath, [change]) === latest,
      );
      matchedCleanupPath = matched ? matched.path : targetPath;
    }
  }

  if (latestMatched > checkedAtMs) {
    const invalidatedAt = new Date(latestMatched).toISOString();
    return {
      invalidated: true,
      invalidatedAt,
      invalidatedByPath: matchedCleanupPath,
      reason: `Overlapping cleanup changed ${matchedCleanupPath}. Re-check required.`,
    };
  }

  return { invalidated: false };
}

export function toInvalidatedRoutineSummary(
  entry: RoutineSummaryEntry,
  invalidation: RoutineSummaryInvalidation,
): InvalidatedRoutineSummary {
  if (entry.invalidated === true) {
    return {
      schemaVersion: 1,
      routineId: entry.routineId,
      policyVersion: entry.policyVersion,
      ...(entry.scanId ? { scanId: entry.scanId } : {}),
      checkedAt: entry.checkedAt,
      invalidated: true,
      invalidatedAt: entry.invalidatedAt,
      invalidatedByPath: entry.invalidatedByPath,
      reason: entry.reason,
      persisted: true,
      expired: true,
      preparationDeadline: null,
    };
  }
  const invalidatedAt =
    invalidation.invalidatedAt || new Date().toISOString();
  const invalidatedByPath = invalidation.invalidatedByPath || "";
  const reason =
    invalidation.reason ||
    (invalidatedByPath
      ? `Overlapping cleanup changed ${invalidatedByPath}. Re-check required.`
      : "Overlapping cleanup changed this scope. Re-check required.");
  return {
    schemaVersion: 1,
    routineId: entry.routineId,
    policyVersion: entry.policyVersion,
    ...(entry.scanId ? { scanId: entry.scanId } : {}),
    checkedAt: entry.checkedAt,
    invalidated: true,
    invalidatedAt,
    invalidatedByPath,
    reason,
    persisted: true,
    expired: true,
    preparationDeadline: null,
  };
}

function cloneEntry(entry: RoutineSummaryEntry): RoutineSummaryEntry {
  if (entry.invalidated === true) {
    return toInvalidatedRoutineSummary(entry, {
      invalidated: true,
      invalidatedAt: entry.invalidatedAt,
      invalidatedByPath: entry.invalidatedByPath,
      reason: entry.reason,
    });
  }
  return {
    ...entry,
    parameters: {
      ...entry.parameters,
      roots: [...entry.parameters.roots],
    },
    summary: {
      ...entry.summary,
      coverage: {
        ...entry.summary.coverage,
        ...(entry.summary.coverage.errorSample
          ? {
              errorSample: entry.summary.coverage.errorSample.map((item) => ({
                ...item,
              })),
            }
          : {}),
      },
      recordedAt: [...entry.summary.recordedAt],
    },
    candidates: entry.candidates.map((candidate) => ({ ...candidate })),
    notices: [...entry.notices],
    invalidated: false,
    persisted: true,
    expired: true,
    preparationDeadline: null,
  };
}

export function compactRoutineSummaries(
  summaries: Record<string, RoutineSummaryEntry>,
  maxBytes: number = ROUTINE_SUMMARIES_MAX_BYTES,
): Record<string, RoutineSummaryEntry> {
  const result: Record<string, RoutineSummaryEntry> = {};
  for (const [id, entry] of Object.entries(summaries)) {
    if (entry) result[id] = cloneEntry(entry);
  }

  let json = JSON.stringify(result);
  if (utf8ByteLength(json) < maxBytes) {
    return result;
  }

  // Step 1: Strip errorSample and notices on persisted entries.
  for (const entry of Object.values(result)) {
    if (entry.invalidated === false) {
      delete entry.summary.coverage.errorSample;
      entry.notices = [];
    }
  }
  json = JSON.stringify(result);
  if (utf8ByteLength(json) < maxBytes) {
    return result;
  }

  // Step 2: Pop trailing candidates on the largest entry until < maxBytes.
  while (utf8ByteLength(json) >= maxBytes) {
    let largestEntry: PersistedRoutineSummary | null = null;
    let largestBytes = -1;
    for (const entry of Object.values(result)) {
      if (entry.invalidated === false && entry.candidates.length > 0) {
        const size = utf8ByteLength(JSON.stringify(entry));
        if (size > largestBytes) {
          largestBytes = size;
          largestEntry = entry;
        }
      }
    }
    if (!largestEntry) break;
    largestEntry.candidates.pop();
    largestEntry.truncatedCandidateCount += 1;
    json = JSON.stringify(result);
  }

  // Step 3: Drop oldest entries if still over budget.
  while (utf8ByteLength(json) >= maxBytes) {
    const keys = Object.keys(result);
    if (keys.length === 0) break;
    let oldestKey = keys[0];
    let oldestTime = Date.parse(result[oldestKey].checkedAt);
    if (!Number.isFinite(oldestTime)) oldestTime = 0;
    for (let i = 1; i < keys.length; i++) {
      const k = keys[i];
      const parsed = Date.parse(result[k].checkedAt);
      const t = Number.isFinite(parsed) ? parsed : 0;
      if (t < oldestTime || (t === oldestTime && k.localeCompare(oldestKey) < 0)) {
        oldestKey = k;
        oldestTime = t;
      }
    }
    delete result[oldestKey];
    json = JSON.stringify(result);
  }

  return result;
}
