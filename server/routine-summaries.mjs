import { summarizeRoutineRun } from "../shared/routine-batch.ts";
import { ROUTINE_MAXIMUM_BYTES } from "../shared/routines.ts";
import {
  ROUTINE_SUMMARY_CANDIDATE_LIMIT,
  ROUTINE_SUMMARY_ERROR_REASON_MAX_CHARS,
  ROUTINE_SUMMARY_ERROR_SAMPLE_LIMIT,
  ROUTINE_SUMMARY_NOTICE_LIMIT,
  compactRoutineSummaries,
  findRoutineSummaryInvalidation,
  toInvalidatedRoutineSummary,
} from "../shared/routine-summaries.ts";
import { getRoutineDefinition, routineDefinitions } from "./routine-policies.mjs";

const isPlainObject = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const VALID_MODES = new Set(["in-app", "guided", "review-only"]);
const VALID_KINDS = new Set(["generated", "worktree"]);
const VALID_AGE_STATES = new Set([
  "off",
  "unknown",
  "possible-old",
  "confirmed-old",
  "recent",
]);

function truncateText(value, maxChars) {
  const str = String(value ?? "");
  if (str.length <= maxChars) return str;
  return maxChars > 3
    ? str.slice(0, maxChars - 3) + "..."
    : str.slice(0, maxChars);
}

function sanitizeCandidate(candidate) {
  if (!isPlainObject(candidate)) return null;
  if (typeof candidate.path !== "string" || !candidate.path) return null;
  if (!VALID_MODES.has(candidate.mode)) return null;
  if (typeof candidate.cleanupSupported !== "boolean") return null;
  if (typeof candidate.reason !== "string") return null;
  if (
    candidate.logicalBytes !== null &&
    (!Number.isSafeInteger(candidate.logicalBytes) || candidate.logicalBytes < 0)
  ) {
    return null;
  }
  if (typeof candidate.estimated !== "boolean") return null;
  if (typeof candidate.complete !== "boolean") return null;
  if (candidate.kind !== undefined && !VALID_KINDS.has(candidate.kind)) {
    return null;
  }
  if (candidate.label !== undefined && typeof candidate.label !== "string") {
    return null;
  }
  if (
    candidate.blockedReason !== undefined &&
    typeof candidate.blockedReason !== "string"
  ) {
    return null;
  }
  if (candidate.restore !== undefined && typeof candidate.restore !== "string") {
    return null;
  }
  if (
    candidate.recordedAt !== undefined &&
    typeof candidate.recordedAt !== "string"
  ) {
    return null;
  }
  if (
    candidate.ageState !== undefined &&
    !VALID_AGE_STATES.has(candidate.ageState)
  ) {
    return null;
  }
  if (
    candidate.hasGuide !== undefined &&
    typeof candidate.hasGuide !== "boolean"
  ) {
    return null;
  }

  const out = {
    path: candidate.path,
    mode: candidate.mode,
    ...(candidate.kind !== undefined ? { kind: candidate.kind } : {}),
    cleanupSupported: candidate.cleanupSupported,
    ...(candidate.label !== undefined ? { label: candidate.label } : {}),
    ...(candidate.blockedReason !== undefined
      ? { blockedReason: candidate.blockedReason }
      : {}),
    reason: candidate.reason,
    ...(candidate.restore !== undefined ? { restore: candidate.restore } : {}),
    logicalBytes: candidate.logicalBytes,
    estimated: candidate.estimated,
    complete: candidate.complete,
    ...(candidate.recordedAt !== undefined
      ? { recordedAt: candidate.recordedAt }
      : {}),
    ...(candidate.ageState !== undefined
      ? { ageState: candidate.ageState }
      : {}),
  };

  if (candidate.hasGuide !== undefined) {
    out.hasGuide = candidate.hasGuide;
  } else if ("guide" in candidate && candidate.guide !== undefined) {
    out.hasGuide = Boolean(candidate.guide);
  }

  return out;
}

export function buildPersistedRoutineSummary(run, definition) {
  const def = definition || getRoutineDefinition(run?.routineId);
  if (!run || run.routineId !== def.id) {
    throw new Error("Routine run does not match definition.");
  }

  const baseSummary = summarizeRoutineRun(run, Boolean(run.scanId));
  const rawErrors = Array.isArray(run.coverage?.errors) ? run.coverage.errors : [];
  const errorSample = rawErrors
    .slice(0, ROUTINE_SUMMARY_ERROR_SAMPLE_LIMIT)
    .map((item) => ({
      path: truncateText(item?.path ?? "", 500),
      reason: truncateText(
        item?.reason ?? "",
        ROUTINE_SUMMARY_ERROR_REASON_MAX_CHARS,
      ),
    }));

  const coverage = {
    complete: Boolean(run.coverage?.complete),
    candidateCount: Number.isSafeInteger(run.coverage?.candidateCount)
      ? run.coverage.candidateCount
      : 0,
    checkedDirectories: Number.isSafeInteger(run.coverage?.checkedDirectories)
      ? run.coverage.checkedDirectories
      : 0,
    errorCount: rawErrors.length,
    ...(errorSample.length > 0 ? { errorSample } : {}),
  };

  const allCandidates = Array.isArray(run.candidates) ? run.candidates : [];
  const kept = [];
  for (const rawCandidate of allCandidates) {
    if (kept.length >= ROUTINE_SUMMARY_CANDIDATE_LIMIT) break;
    const sanitized = sanitizeCandidate(rawCandidate);
    if (sanitized) kept.push(sanitized);
  }

  const notices = Array.isArray(run.notices)
    ? run.notices
        .filter((n) => typeof n === "string" && n.length > 0)
        .slice(0, ROUTINE_SUMMARY_NOTICE_LIMIT)
        .map((n) => truncateText(n, 500))
    : [];

  return {
    schemaVersion: 1,
    routineId: def.id,
    policyVersion: run.policyVersion ?? def.policyVersion,
    ...(typeof run.scanId === "string" && run.scanId
      ? { scanId: run.scanId }
      : {}),
    checkedAt: run.checkedAt,
    status: coverage.complete ? "successful" : "partial",
    parameters: {
      routineId: def.id,
      policyVersion: run.parameters.policyVersion,
      minimumBytes: run.parameters.minimumBytes,
      minimumAgeDays: run.parameters.minimumAgeDays,
      roots: [...(run.parameters.roots || [])],
    },
    summary: {
      candidateCount: baseSummary.candidateCount,
      scopeCount: baseSummary.scopeCount,
      knownBytes: baseSummary.knownBytes,
      unknownSizeCount: baseSummary.unknownSizeCount,
      estimated: baseSummary.estimated,
      incomplete: baseSummary.incomplete,
      coverage,
      checkedAt: baseSummary.checkedAt,
      recordedAt: [...baseSummary.recordedAt],
    },
    candidates: kept,
    truncatedCandidateCount: Math.max(0, allCandidates.length - kept.length),
    notices,
    invalidated: false,
    persisted: true,
    expired: true,
    preparationDeadline: null,
  };
}

function validateParameters(parameters, routineId) {
  if (!isPlainObject(parameters)) return null;
  if (parameters.routineId !== routineId) return null;
  if (!Number.isSafeInteger(parameters.policyVersion) || parameters.policyVersion < 1) return null;
  if (
    !Number.isSafeInteger(parameters.minimumBytes) ||
    parameters.minimumBytes < 0 ||
    parameters.minimumBytes > ROUTINE_MAXIMUM_BYTES
  ) {
    return null;
  }
  if (
    parameters.minimumAgeDays !== null &&
    (!Number.isSafeInteger(parameters.minimumAgeDays) ||
      parameters.minimumAgeDays < 0 ||
      parameters.minimumAgeDays > 36500)
  ) {
    return null;
  }
  if (
    !Array.isArray(parameters.roots) ||
    !parameters.roots.every((r) => typeof r === "string")
  ) {
    return null;
  }
  return {
    routineId,
    policyVersion: parameters.policyVersion,
    minimumBytes: parameters.minimumBytes,
    minimumAgeDays: parameters.minimumAgeDays,
    roots: [...parameters.roots],
  };
}

function validateSummaryValue(summary) {
  if (!isPlainObject(summary)) return null;
  if (
    !Number.isSafeInteger(summary.candidateCount) ||
    summary.candidateCount < 0 ||
    !Number.isSafeInteger(summary.scopeCount) ||
    summary.scopeCount < 0 ||
    (summary.knownBytes !== null &&
      (!Number.isSafeInteger(summary.knownBytes) || summary.knownBytes < 0)) ||
    !Number.isSafeInteger(summary.unknownSizeCount) ||
    summary.unknownSizeCount < 0 ||
    typeof summary.estimated !== "boolean" ||
    typeof summary.incomplete !== "boolean" ||
    typeof summary.checkedAt !== "string" ||
    !Number.isFinite(Date.parse(summary.checkedAt)) ||
    !Array.isArray(summary.recordedAt) ||
    !summary.recordedAt.every((r) => typeof r === "string")
  ) {
    return null;
  }

  const cov = summary.coverage;
  if (!isPlainObject(cov)) return null;
  if (
    typeof cov.complete !== "boolean" ||
    !Number.isSafeInteger(cov.candidateCount) ||
    cov.candidateCount < 0 ||
    !Number.isSafeInteger(cov.checkedDirectories) ||
    cov.checkedDirectories < 0 ||
    !Number.isSafeInteger(cov.errorCount) ||
    cov.errorCount < 0
  ) {
    return null;
  }

  let errorSample;
  if (cov.errorSample !== undefined) {
    if (!Array.isArray(cov.errorSample)) return null;
    errorSample = [];
    for (const item of cov.errorSample.slice(
      0,
      ROUTINE_SUMMARY_ERROR_SAMPLE_LIMIT,
    )) {
      if (
        !isPlainObject(item) ||
        typeof item.path !== "string" ||
        typeof item.reason !== "string"
      ) {
        return null;
      }
      errorSample.push({
        path: truncateText(item.path, 500),
        reason: truncateText(
          item.reason,
          ROUTINE_SUMMARY_ERROR_REASON_MAX_CHARS,
        ),
      });
    }
  }

  return {
    candidateCount: summary.candidateCount,
    scopeCount: summary.scopeCount,
    knownBytes: summary.knownBytes,
    unknownSizeCount: summary.unknownSizeCount,
    estimated: summary.estimated,
    incomplete: summary.incomplete,
    coverage: {
      complete: cov.complete,
      candidateCount: cov.candidateCount,
      checkedDirectories: cov.checkedDirectories,
      errorCount: cov.errorCount,
      ...(errorSample && errorSample.length > 0 ? { errorSample } : {}),
    },
    checkedAt: summary.checkedAt,
    recordedAt: [...summary.recordedAt],
  };
}

function validateSummaryEntry(routineId, raw) {
  if (!isPlainObject(raw)) return null;
  if (raw.schemaVersion !== 1) return null;
  if (raw.routineId !== routineId) return null;
  try {
    getRoutineDefinition(routineId);
  } catch {
    return null;
  }
  if (!Number.isSafeInteger(raw.policyVersion) || raw.policyVersion < 1) return null;
  if (
    typeof raw.checkedAt !== "string" ||
    !Number.isFinite(Date.parse(raw.checkedAt))
  ) {
    return null;
  }
  if (
    raw.scanId !== undefined &&
    (typeof raw.scanId !== "string" || raw.scanId.length === 0)
  ) {
    return null;
  }

  if (raw.invalidated === true) {
    if (
      typeof raw.invalidatedAt !== "string" ||
      !Number.isFinite(Date.parse(raw.invalidatedAt)) ||
      typeof raw.invalidatedByPath !== "string" ||
      typeof raw.reason !== "string"
    ) {
      return null;
    }
    return {
      schemaVersion: 1,
      routineId,
      policyVersion: raw.policyVersion,
      ...(raw.scanId !== undefined ? { scanId: raw.scanId } : {}),
      checkedAt: raw.checkedAt,
      invalidated: true,
      invalidatedAt: raw.invalidatedAt,
      invalidatedByPath: raw.invalidatedByPath,
      reason: raw.reason,
      persisted: true,
      expired: true,
      preparationDeadline: null,
    };
  }

  if (raw.invalidated !== false) return null;
  if (raw.status !== "successful" && raw.status !== "partial") return null;

  const parameters = validateParameters(raw.parameters, routineId);
  if (!parameters) return null;

  const summary = validateSummaryValue(raw.summary);
  if (!summary) return null;

  if (!Array.isArray(raw.candidates)) return null;
  const candidates = [];
  for (const item of raw.candidates) {
    const sanitized = sanitizeCandidate(item);
    if (!sanitized) return null;
    candidates.push(sanitized);
  }
  const keptCandidates = candidates.slice(0, ROUTINE_SUMMARY_CANDIDATE_LIMIT);
  const baseTruncated =
    Number.isSafeInteger(raw.truncatedCandidateCount) &&
    raw.truncatedCandidateCount >= 0
      ? raw.truncatedCandidateCount
      : null;
  if (baseTruncated === null) return null;

  if (
    !Array.isArray(raw.notices) ||
    !raw.notices.every((n) => typeof n === "string")
  ) {
    return null;
  }

  return {
    schemaVersion: 1,
    routineId,
    policyVersion: raw.policyVersion,
    ...(raw.scanId !== undefined ? { scanId: raw.scanId } : {}),
    checkedAt: raw.checkedAt,
    status: raw.status,
    parameters,
    summary,
    candidates: keptCandidates,
    truncatedCandidateCount:
      baseTruncated + Math.max(0, candidates.length - keptCandidates.length),
    notices: raw.notices
      .slice(0, ROUTINE_SUMMARY_NOTICE_LIMIT)
      .map((n) => truncateText(n, 500)),
    invalidated: false,
    persisted: true,
    expired: true,
    preparationDeadline: null,
  };
}

export function loadRoutineSummaries(stored) {
  if (!isPlainObject(stored)) return {};
  const loaded = {};
  for (const [routineId, raw] of Object.entries(stored)) {
    const valid = validateSummaryEntry(routineId, raw);
    if (valid) {
      loaded[routineId] = valid;
    }
  }
  return compactRoutineSummaries(loaded);
}

export function projectRoutineSummaries(
  summaries,
  cleanups,
  definitions = routineDefinitions,
) {
  if (!isPlainObject(summaries)) return {};
  const defMap = new Map(
    (definitions || []).map((definition) => [definition.id, definition]),
  );
  const projected = {};
  for (const [routineId, entry] of Object.entries(summaries)) {
    if (!entry) continue;
    const def = defMap.get(routineId);
    if (!def || entry.policyVersion !== def.policyVersion) continue;
    if (entry.invalidated === true) {
      projected[routineId] = toInvalidatedRoutineSummary(entry, {
        invalidated: true,
        invalidatedAt: entry.invalidatedAt,
        invalidatedByPath: entry.invalidatedByPath,
        reason: entry.reason,
      });
      continue;
    }
    const invalidation = findRoutineSummaryInvalidation(entry, cleanups);
    if (invalidation.invalidated) {
      projected[routineId] = toInvalidatedRoutineSummary(entry, invalidation);
    } else {
      projected[routineId] = {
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
                  errorSample: entry.summary.coverage.errorSample.map((e) => ({
                    ...e,
                  })),
                }
              : {}),
          },
          recordedAt: [...entry.summary.recordedAt],
        },
        candidates: entry.candidates.map((c) => ({ ...c })),
        notices: [...entry.notices],
        invalidated: false,
        persisted: true,
        expired: true,
        preparationDeadline: null,
      };
    }
  }
  return projected;
}
