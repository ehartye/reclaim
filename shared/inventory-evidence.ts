export type EvidenceLifecycle = "completed" | "cancelled" | "failed";

export type CoverageStatus = "complete" | "partial" | "unknown";

export type OmissionCounters = {
  policyExcluded: number;
  protected: number;
  unavailable: number;
  changed: number;
  limited: number;
};

export type OmissionDetail = {
  kind: keyof OmissionCounters;
  path: string;
  reason: string;
};

export type CoverageEvidence = {
  status: CoverageStatus;
  omissions: OmissionCounters;
  details: OmissionDetail[];
  omittedDetailCount: number;
};

export type FreshnessKind = "fresh" | "mixed" | "cached" | "unknown";

export type FreshnessEvidence = {
  kind: FreshnessKind;
  measuredAt: string | null;
  sourceInventoryAt: string | null;
  checkedAt: string | null;
};

export type SizeEvidenceKind = "measured" | "lower-bound" | "cached" | "unknown";

export type SizeEvidence = {
  kind: SizeEvidenceKind;
  logicalBytes: number | null;
  measuredAt: string | null;
};

export type ThresholdClassification =
  | "qualified-match"
  | "no-recorded-match"
  | "unverified-lead";

export type ThresholdClassificationResult = {
  classification: ThresholdClassification;
  label: string;
  reviewOnly: boolean;
  sourceInventoryAt: string | null;
};

export type LegacyReportEvidence = {
  lifecycle: EvidenceLifecycle;
  coverage: CoverageEvidence;
  freshness: FreshnessEvidence;
  sizeEvidence: SizeEvidence;
};

export type LegacyDirectoryEvidence = {
  sizeEvidence: SizeEvidence;
  freshness: FreshnessEvidence;
};

export type LegacySkippedOrErrorLike = {
  path?: unknown;
  reason?: unknown;
};

export type LegacyFolderSizingLike = {
  accountingVersion?: unknown;
  minimumBytes?: unknown;
  basis?: unknown;
  scopeComplete?: unknown;
  matchingCount?: unknown;
  estimated?: unknown;
  cachedBranchCount?: unknown;
  prunedDirectoryCount?: unknown;
  visitedDirectoryCount?: unknown;
  freshFileCount?: unknown;
  cacheDate?: unknown;
};

export type LegacyReportLike = {
  root?: unknown;
  status?: unknown;
  startedAt?: unknown;
  completedAt?: unknown;
  totalBytes?: unknown;
  folderSizing?: LegacyFolderSizingLike | null;
  skipped?: readonly LegacySkippedOrErrorLike[] | null;
  errors?: readonly LegacySkippedOrErrorLike[] | null;
  notices?: readonly unknown[] | null;
  coverage?: CoverageEvidence | null;
};

export type LegacyDirectoryLike = {
  path?: unknown;
  bytes?: unknown;
  complete?: unknown;
  estimated?: unknown;
  measuredAt?: unknown;
};

export const MAX_OMISSION_DETAILS = 1000;

export const THRESHOLD_LABELS = {
  qualifiedMatch: "Recorded match",
  noRecordedMatch: "No recorded match",
  unverifiedLead: "Threshold unverified · Review only",
} as const;

const ISO_DATE_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-](\d{2}):(\d{2}))$/;

export function isValidIsoDate(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const parts = ISO_DATE_PATTERN.exec(value);
  if (!parts) return false;
  const year = Number(parts[1]);
  const month = Number(parts[2]);
  const day = Number(parts[3]);
  const hour = Number(parts[4]);
  const minute = Number(parts[5]);
  const second = Number(parts[6]);
  const offsetHour = Number(parts[7] ?? 0);
  const offsetMinute = Number(parts[8] ?? 0);
  if (month < 1 || month > 12) return false;
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (day < 1 || day > daysInMonth) return false;
  if (hour > 23 || minute > 59 || second > 59) return false;
  if (offsetHour > 23 || offsetMinute > 59) return false;
  return Number.isFinite(Date.parse(value));
}

export function isValidLogicalBytes(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function validIsoOrNull(value: unknown): string | null {
  return isValidIsoDate(value) ? value : null;
}

export function emptyOmissionCounters(): OmissionCounters {
  return {
    policyExcluded: 0,
    protected: 0,
    unavailable: 0,
    changed: 0,
    limited: 0,
  };
}

export function hasPartialOmissions(omissions: OmissionCounters): boolean {
  return (
    omissions.unavailable > 0 ||
    omissions.changed > 0 ||
    omissions.limited > 0
  );
}

export function hasAnyOmissions(omissions: OmissionCounters): boolean {
  return (
    omissions.policyExcluded > 0 ||
    omissions.protected > 0 ||
    hasPartialOmissions(omissions)
  );
}

const KNOWN_POLICY_SKIP_REASONS = new Set([
  "Your exclusion",
  "Cloud folder excluded",
  "Your exclusion or cloud setting",
  "Excluded by your settings",
  "Link, offline file or cloud placeholder",
  "Excluded or linked entry",
]);

export function classifyOmissionReason(
  reason: unknown,
  source: "skip" | "error" | "notice" = "skip",
): keyof OmissionCounters {
  const text = typeof reason === "string" ? reason.trim() : "";
  if (source === "skip") {
    if (
      text === "Protected system folder" ||
      /^protected system folder/i.test(text)
    ) {
      return "protected";
    }
    if (
      KNOWN_POLICY_SKIP_REASONS.has(text) ||
      /\b(exclusion|excluded|cloud)\b/i.test(text)
    ) {
      return "policyExcluded";
    }
    return "unavailable";
  }
  if (source === "notice") {
    if (/\b(limit|limited|budget|pruned|truncated|aborted|cancelled)\b/i.test(text)) {
      return "limited";
    }
    return "unavailable";
  }
  if (/changed while counting|\bchanged\b/i.test(text)) {
    return "changed";
  }
  if (/\b(aborted|cancelled|canceled|limit|budget|timed out|timeout)\b/i.test(text)) {
    return "limited";
  }
  return "unavailable";
}

function defaultCaseInsensitive(): boolean {
  return typeof process !== "undefined" && process.platform === "win32";
}

function normalizePathKey(value: string, caseInsensitive: boolean): string {
  const raw = value.trim();
  if (!raw) return "";
  const isDrive = /^[a-z]:/i.test(raw);
  const isUnc = /^\\\\/.test(raw);
  const sep = isDrive || isUnc || caseInsensitive ? "\\" : "/";
  let norm = raw.replace(/[\\/]+/g, sep);
  if (isUnc && !norm.startsWith("\\\\")) {
    norm = "\\" + norm;
  }
  if (isDrive) {
    if (/^[a-z]:$/i.test(norm)) norm += "\\";
    else if (!/^[a-z]:\\$/i.test(norm)) norm = norm.replace(/\\+$/, "");
  } else if (norm.length > 1) {
    norm = norm.replace(/[\\/]+$/, "");
  }
  return caseInsensitive ? norm.toLowerCase() : norm;
}

function isPathWithin(targetPath: string, parentPath: string): boolean {
  const caseInsensitive =
    defaultCaseInsensitive() ||
    /^[a-z]:/i.test(targetPath) ||
    /^[a-z]:/i.test(parentPath) ||
    /^\\\\/.test(targetPath) ||
    /^\\\\/.test(parentPath);
  const target = normalizePathKey(targetPath, caseInsensitive);
  const parent = normalizePathKey(parentPath, caseInsensitive);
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

export function classifyThresholdEvidence(
  sizeEvidence: SizeEvidence | null | undefined,
  minimumBytes: number,
  options: { sourceInventoryAt?: string | null } = {},
): ThresholdClassificationResult {
  const sourceInventoryAt = validIsoOrNull(options?.sourceInventoryAt);
  const validMinimum =
    typeof minimumBytes === "number" &&
    Number.isSafeInteger(minimumBytes) &&
    minimumBytes >= 0;

  if (
    !sizeEvidence ||
    typeof sizeEvidence !== "object" ||
    sizeEvidence.kind !== "measured" ||
    !isValidLogicalBytes(sizeEvidence.logicalBytes) ||
    !validMinimum
  ) {
    return {
      classification: "unverified-lead",
      label: THRESHOLD_LABELS.unverifiedLead,
      reviewOnly: true,
      sourceInventoryAt,
    };
  }

  if (sizeEvidence.logicalBytes > minimumBytes) {
    return {
      classification: "qualified-match",
      label: THRESHOLD_LABELS.qualifiedMatch,
      reviewOnly: false,
      sourceInventoryAt,
    };
  }

  return {
    classification: "no-recorded-match",
    label: THRESHOLD_LABELS.noRecordedMatch,
    reviewOnly: false,
    sourceInventoryAt,
  };
}

function pushOmissionDetail(
  details: OmissionDetail[],
  detail: OmissionDetail,
  omittedCountRef: { value: number },
): void {
  if (details.length < MAX_OMISSION_DETAILS) {
    details.push(detail);
  } else {
    omittedCountRef.value += 1;
  }
}

export function adaptLegacyReportEvidence(
  report: LegacyReportLike | null | undefined,
): LegacyReportEvidence {
  if (!report || typeof report !== "object") {
    return {
      lifecycle: "failed",
      coverage: {
        status: "unknown",
        omissions: emptyOmissionCounters(),
        details: [],
        omittedDetailCount: 0,
      },
      freshness: {
        kind: "unknown",
        measuredAt: null,
        sourceInventoryAt: null,
        checkedAt: null,
      },
      sizeEvidence: {
        kind: "unknown",
        logicalBytes: null,
        measuredAt: null,
      },
    };
  }

  const rawStatus = typeof report.status === "string" ? report.status : "";
  const lifecycle: EvidenceLifecycle =
    rawStatus === "cancelled"
      ? "cancelled"
      : rawStatus === "completed" || rawStatus === "partial"
        ? "completed"
        : "failed";

  const omissions = emptyOmissionCounters();
  const details: OmissionDetail[] = [];
  const omittedCountRef = { value: 0 };
  const rootPath = typeof report.root === "string" ? report.root : "";

  const skippedList = Array.isArray(report.skipped) ? report.skipped : [];
  const errorsList = Array.isArray(report.errors) ? report.errors : [];

  for (const entry of skippedList) {
    if (!entry || typeof entry !== "object") continue;
    const kind = classifyOmissionReason(entry.reason, "skip");
    omissions[kind] += 1;
    pushOmissionDetail(
      details,
      {
        kind,
        path: typeof entry.path === "string" ? entry.path : "",
        reason: typeof entry.reason === "string" ? entry.reason : "Skipped entry",
      },
      omittedCountRef,
    );
  }

  for (const entry of errorsList) {
    if (!entry || typeof entry !== "object") continue;
    const kind = classifyOmissionReason(entry.reason, "error");
    omissions[kind] += 1;
    pushOmissionDetail(
      details,
      {
        kind,
        path: typeof entry.path === "string" ? entry.path : "",
        reason:
          typeof entry.reason === "string" ? entry.reason : "Scan error",
      },
      omittedCountRef,
    );
  }

  const folderSizing =
    report.folderSizing && typeof report.folderSizing === "object"
      ? report.folderSizing
      : null;
  const hasEstimatedFlag = folderSizing?.estimated === true;
  const cachedBranchCount =
    typeof folderSizing?.cachedBranchCount === "number" &&
    Number.isSafeInteger(folderSizing.cachedBranchCount) &&
    folderSizing.cachedBranchCount > 0
      ? folderSizing.cachedBranchCount
      : 0;
  const prunedDirectoryCount =
    typeof folderSizing?.prunedDirectoryCount === "number" &&
    Number.isSafeInteger(folderSizing.prunedDirectoryCount) &&
    folderSizing.prunedDirectoryCount > 0
      ? folderSizing.prunedDirectoryCount
      : 0;
  const isCachedEstimate =
    hasEstimatedFlag || cachedBranchCount > 0 || prunedDirectoryCount > 0;

  if (isCachedEstimate) {
    const count = cachedBranchCount > 0 ? cachedBranchCount : 1;
    omissions.limited += count;
    pushOmissionDetail(
      details,
      {
        kind: "limited",
        path: rootPath,
        reason: "Cached branch pruning omitted descendant inspection.",
      },
      omittedCountRef,
    );
  }

  if (rawStatus === "cancelled" && omissions.limited === 0) {
    omissions.limited += 1;
    pushOmissionDetail(
      details,
      {
        kind: "limited",
        path: rootPath,
        reason: "Scan stopped before finishing.",
      },
      omittedCountRef,
    );
  }

  const hasPolicyOnlyOmissions =
    omissions.policyExcluded > 0 || omissions.protected > 0;
  const scopeCompleteFlag = folderSizing?.scopeComplete;
  const contradictoryCompleted =
    rawStatus === "completed" &&
    (scopeCompleteFlag === false ||
      isCachedEstimate ||
      hasPartialOmissions(omissions));
  const unexplainedPartial =
    rawStatus === "partial" &&
    !isCachedEstimate &&
    !hasPartialOmissions(omissions) &&
    !hasPolicyOnlyOmissions;

  if (unexplainedPartial || contradictoryCompleted) {
    if (!hasPartialOmissions(omissions) && !isCachedEstimate) {
      omissions.limited += 1;
      pushOmissionDetail(
        details,
        {
          kind: "limited",
          path: rootPath,
          reason: contradictoryCompleted
            ? "Report status and scope completion flags disagree."
            : "Partial scan did not finish full scope.",
        },
        omittedCountRef,
      );
    }
  }

  let coverageStatus: CoverageStatus;
  if (rawStatus === "failed") {
    coverageStatus = hasAnyOmissions(omissions) ? "partial" : "unknown";
  } else if (!folderSizing || (rawStatus !== "completed" && rawStatus !== "partial" && rawStatus !== "cancelled")) {
    coverageStatus = hasPartialOmissions(omissions) ? "partial" : "unknown";
  } else if (
    hasPartialOmissions(omissions) ||
    rawStatus === "cancelled" ||
    scopeCompleteFlag === false && !hasPolicyOnlyOmissions ||
    scopeCompleteFlag !== true && !hasPolicyOnlyOmissions && rawStatus !== "completed"
  ) {
    coverageStatus = "partial";
  } else if (
    scopeCompleteFlag === undefined &&
    rawStatus === "completed" &&
    !hasPolicyOnlyOmissions
  ) {
    coverageStatus = "unknown";
  } else {
    coverageStatus = "complete";
  }

  const completedAtValid = validIsoOrNull(report.completedAt);
  const hasMalformedCacheDate =
    folderSizing !== null &&
    folderSizing.cacheDate !== undefined &&
    folderSizing.cacheDate !== null &&
    !isValidIsoDate(folderSizing.cacheDate);
  const cacheDateValid = validIsoOrNull(folderSizing?.cacheDate);
  const sourceInventoryAt = completedAtValid;

  let freshnessMeasuredAt: string | null = null;
  let freshnessKind: FreshnessKind = "unknown";

  if (lifecycle !== "failed" && coverageStatus !== "unknown") {
    if (isCachedEstimate) {
      if (hasMalformedCacheDate) {
        freshnessMeasuredAt = null;
        freshnessKind = "unknown";
      } else {
        freshnessMeasuredAt = cacheDateValid ?? completedAtValid;
        if (freshnessMeasuredAt) {
          const freshFiles =
            typeof folderSizing?.freshFileCount === "number" &&
            Number.isSafeInteger(folderSizing.freshFileCount) &&
            folderSizing.freshFileCount > 0;
          const visitedDirs =
            typeof folderSizing?.visitedDirectoryCount === "number" &&
            Number.isSafeInteger(folderSizing.visitedDirectoryCount) &&
            folderSizing.visitedDirectoryCount > 0;
          freshnessKind = freshFiles || visitedDirs ? "mixed" : "cached";
        }
      }
    } else if (completedAtValid) {
      freshnessMeasuredAt = completedAtValid;
      freshnessKind = "fresh";
    }
  }

  const logicalBytes = isValidLogicalBytes(report.totalBytes)
    ? report.totalBytes
    : null;

  let sizeEvidence: SizeEvidence;
  if (
    logicalBytes === null ||
    lifecycle === "failed" ||
    coverageStatus === "unknown" ||
    freshnessKind === "unknown"
  ) {
    sizeEvidence = {
      kind: "unknown",
      logicalBytes: null,
      measuredAt: null,
    };
  } else if (isCachedEstimate) {
    sizeEvidence = {
      kind: "cached",
      logicalBytes,
      measuredAt: freshnessMeasuredAt,
    };
  } else if (
    coverageStatus === "complete" &&
    !hasAnyOmissions(omissions) &&
    rawStatus === "completed" &&
    scopeCompleteFlag === true &&
    folderSizing?.estimated !== true
  ) {
    sizeEvidence = {
      kind: "measured",
      logicalBytes,
      measuredAt: freshnessMeasuredAt,
    };
  } else {
    sizeEvidence = {
      kind: "lower-bound",
      logicalBytes,
      measuredAt: freshnessMeasuredAt,
    };
  }

  return {
    lifecycle,
    coverage: {
      status: coverageStatus,
      omissions,
      details,
      omittedDetailCount: omittedCountRef.value,
    },
    freshness: {
      kind: freshnessKind,
      measuredAt: freshnessMeasuredAt,
      sourceInventoryAt,
      checkedAt: null,
    },
    sizeEvidence,
  };
}

function reportHasContainingOmission(
  dirPath: string | null,
  report: LegacyReportLike | null | undefined,
): boolean {
  if (!report || typeof report !== "object") return false;
  if (report.status === "failed") return true;

  const skippedList = Array.isArray(report.skipped) ? report.skipped : [];
  const errorsList = Array.isArray(report.errors) ? report.errors : [];
  if (skippedList.length >= MAX_OMISSION_DETAILS || errorsList.length >= MAX_OMISSION_DETAILS) {
    return true;
  }

  if (report.coverage && typeof report.coverage === "object") {
    const cov = report.coverage;
    if (cov.omittedDetailCount > 0) return true;
    const details = Array.isArray(cov.details) ? cov.details : [];
    for (const detail of details) {
      if (!detail || typeof detail.path !== "string" || !detail.path) return true;
      if (!dirPath) return true;
      if (isPathWithin(detail.path, dirPath)) return true;
    }
    if (details.length === 0 && hasAnyOmissions(cov.omissions)) {
      return true;
    }
    return false;
  }

  for (const entry of [...skippedList, ...errorsList]) {
    if (!entry || typeof entry !== "object") continue;
    const omissionPath = typeof entry.path === "string" ? entry.path : "";
    if (!omissionPath || !dirPath) return true;
    if (isPathWithin(omissionPath, dirPath)) return true;
  }

  return false;
}

export function adaptLegacyDirectoryEvidence(
  dir: LegacyDirectoryLike | null | undefined,
  report?: LegacyReportLike | null | undefined,
): LegacyDirectoryEvidence {
  const sourceInventoryAt = validIsoOrNull(report?.completedAt);

  if (!dir || typeof dir !== "object" || !isValidLogicalBytes(dir.bytes)) {
    return {
      sizeEvidence: {
        kind: "unknown",
        logicalBytes: null,
        measuredAt: null,
      },
      freshness: {
        kind: "unknown",
        measuredAt: null,
        sourceInventoryAt,
        checkedAt: null,
      },
    };
  }

  const hasExplicitMeasuredAt =
    dir.measuredAt !== undefined && dir.measuredAt !== null;
  const measuredAt = hasExplicitMeasuredAt
    ? validIsoOrNull(dir.measuredAt)
    : sourceInventoryAt;

  const dirPath = typeof dir.path === "string" && dir.path ? dir.path : null;

  if (dir.estimated === true) {
    return {
      sizeEvidence: {
        kind: "cached",
        logicalBytes: dir.bytes,
        measuredAt,
      },
      freshness: {
        kind: measuredAt ? "cached" : "unknown",
        measuredAt,
        sourceInventoryAt,
        checkedAt: null,
      },
    };
  }

  const containingOmissions = reportHasContainingOmission(dirPath, report);
  if (dir.complete === true && !containingOmissions) {
    return {
      sizeEvidence: {
        kind: "measured",
        logicalBytes: dir.bytes,
        measuredAt,
      },
      freshness: {
        kind: measuredAt ? "fresh" : "unknown",
        measuredAt,
        sourceInventoryAt,
        checkedAt: null,
      },
    };
  }

  return {
    sizeEvidence: {
      kind: "lower-bound",
      logicalBytes: dir.bytes,
      measuredAt,
    },
    freshness: {
      kind: measuredAt ? "fresh" : "unknown",
      measuredAt,
      sourceInventoryAt,
      checkedAt: null,
    },
  };
}
