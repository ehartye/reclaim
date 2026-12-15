import {
  adaptLegacyReportEvidence,
  hasAnyOmissions,
  hasPartialOmissions,
  isValidIsoDate,
} from "../shared/inventory-evidence.ts";
import type {
  CoverageEvidence,
  EvidenceLifecycle,
  FreshnessEvidence,
  Scan,
  SizeEvidence,
} from "./types";
const expected = new Map([
  ["Your exclusion", "Excluded by settings"],
  ["Protected system folder", "Protected system folders"],
  ["Cloud folder excluded", "Cloud folders excluded by settings"],
  ["Your exclusion or cloud setting", "Excluded by settings"],
  ["Excluded by your settings", "Excluded by settings"],
  [
    "Link, offline file or cloud placeholder",
    "Links, offline or cloud entries not inspected",
  ],
  ["Excluded or linked entry", "Excluded or linked entries not inspected"],
]);
export function presentScanCoverage(scan: Scan) {
  const adapted = adaptLegacyReportEvidence(scan);
  const lifecycle: EvidenceLifecycle = scan.lifecycle ?? adapted.lifecycle;
  const coverageEvidence: CoverageEvidence = scan.coverage ?? adapted.coverage;
  const freshness: FreshnessEvidence = scan.freshness ?? adapted.freshness;
  const sizeEvidence: SizeEvidence = scan.sizeEvidence ?? adapted.sizeEvidence;

  const groups = new Map<string, { label: string; paths: Scan["skipped"] }>();
  const unresolved: Scan["skipped"] = [];
  for (const entry of scan.skipped || []) {
    const label = expected.get(entry.reason);
    if (!label) {
      unresolved.push(entry);
      continue;
    }
    const group = groups.get(label) || { label, paths: [] };
    group.paths.push(entry);
    groups.set(label, group);
  }
  const cacheNotices = (scan.notices || []).filter((n) =>
    n.startsWith("Folder cache could not be saved:"),
  );
  const notices = (scan.notices || []).filter(
    (n) =>
      !cacheNotices.includes(n) &&
      !n.startsWith("Coverage is incomplete; folder totals are lower bounds"),
  );
  const omissions = coverageEvidence.omissions;
  const policyOmissionCount = omissions.policyExcluded + omissions.protected;
  const attentionCount =
    (scan.errors?.length || 0) +
    unresolved.length +
    Math.max(
      0,
      omissions.unavailable +
        omissions.changed -
        ((scan.errors?.length || 0) + unresolved.length),
    );
  const issueCount = Math.max(
    (scan.errors?.length || 0) + unresolved.length,
    omissions.unavailable + omissions.changed,
  );
  const cachedOrPruned =
    sizeEvidence.kind === "cached" ||
    freshness.kind === "cached" ||
    freshness.kind === "mixed" ||
    Boolean(scan.folderSizing?.estimated) ||
    omissions.limited > 0;
  const truncated =
    (scan.skipped?.length || 0) >= 1000 ||
    (scan.errors?.length || 0) >= 1000 ||
    coverageEvidence.omittedDetailCount > 0;

  const isHealthyCompleted =
    lifecycle === "completed" &&
    coverageEvidence.status === "complete" &&
    !hasAnyOmissions(omissions) &&
    issueCount === 0 &&
    !cachedOrPruned &&
    (sizeEvidence.kind === "measured" ||
      (!scan.sizeEvidence && !isValidIsoDate(scan.completedAt)));

  const label =
    lifecycle === "cancelled"
      ? "Stopped"
      : lifecycle === "failed"
        ? "Failed"
        : issueCount > 0
          ? "Review scan issues"
          : isHealthyCompleted
            ? "Finished"
            : lifecycle === "completed" &&
                (coverageEvidence.status !== "unknown" ||
                  policyOmissionCount > 0 ||
                  cachedOrPruned)
              ? "Results available"
              : "Status unknown";

  const summary =
    lifecycle === "cancelled"
      ? "Scan stopped before finishing. Results cover only the entries counted before cancellation."
      : lifecycle === "failed"
        ? "The scan failed. Review the recorded problems before relying on these results."
        : issueCount > 0
          ? `${issueCount.toLocaleString()} recorded scan issue${issueCount === 1 ? " needs" : "s need"} attention. Exclusions and protections are listed separately.`
          : isHealthyCompleted
            ? "The scan finished within its recorded scope."
            : cachedOrPruned && policyOmissionCount > 0
              ? "Results are available with cached branch estimates and excluded/protected paths. This is not a failure, but it does not establish full physical-disk completeness."
              : cachedOrPruned
                ? "Results are available using dated cached branch estimates. This is not a failure, but skipped descendants may have changed."
                : policyOmissionCount > 0
                  ? "Results are available for the requested policy scope. Excluded or protected folders remain outside measured totals, so this does not establish complete coverage or full physical-disk completeness."
                  : "Results are available with omissions or unknown coverage. This saved report does not establish complete coverage.";

  const tone: "neutral" | "info" | "warning" | "error" =
    lifecycle === "failed"
      ? "error"
      : lifecycle === "cancelled" || issueCount > 0
        ? "warning"
        : "info";

  const sourceInventoryAt = isValidIsoDate(freshness.sourceInventoryAt)
    ? freshness.sourceInventoryAt
    : isValidIsoDate(scan.completedAt)
      ? scan.completedAt
      : null;

  return {
    label,
    summary,
    tone,
    lifecycle,
    coverageEvidence,
    freshness,
    sizeEvidence,
    sourceInventoryAt,
    policyOmissionCount,
    partialOmissionCount:
      omissions.unavailable + omissions.changed + omissions.limited,
    cachedOrPruned,
    groups: [...groups.values()],
    unresolved,
    cacheNotices,
    notices,
    issueCount,
    truncated,
    sizeExplanation:
      sizeEvidence.kind === "cached" || scan.folderSizing?.estimated
        ? "Some sizes reuse dated cache measurements. Mixed totals are estimates and may be higher or lower than current sizes."
        : sizeEvidence.kind === "lower-bound" ||
            lifecycle !== "completed" ||
            coverageEvidence.status !== "complete" ||
            hasAnyOmissions(omissions) ||
            hasPartialOmissions(omissions) ||
            issueCount > 0 ||
            attentionCount > 0
          ? "Folder totals count only inspected entries. Excluded or unreadable contents are not included, so full-folder sizes remain lower bounds."
          : "Sizes describe the recorded scan, not current free space or guaranteed deletion savings.",
    showBanner:
      !isHealthyCompleted || issueCount > 0 || cacheNotices.length > 0,
  };
}
