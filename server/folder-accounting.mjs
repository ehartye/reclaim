import path from "node:path";

export function rollupFolderRows(dirs, issues, startedAt) {
  const children = new Map();
  for (const d of dirs.values()) {
    const parent = path.dirname(d.path);
    if (parent !== d.path)
      children.set(parent, (children.get(parent) || 0) + 1);
  }
  for (const issue of issues) {
    const issuePath = typeof issue === "string" ? issue : issue?.path;
    const issueKind =
      typeof issue === "string" ? "unavailable" : issue?.kind || "unavailable";
    const d = issuePath
      ? dirs.get(issuePath) || dirs.get(path.dirname(issuePath))
      : undefined;
    if (d) {
      d.complete = false;
      if (issueKind === "policyExcluded") d.hasPolicyExcluded = true;
      else if (issueKind === "protected") d.hasProtected = true;
      else d.hasPartialOmission = true;
    }
  }
  for (const d of dirs.values()) {
    if (!d.estimated && (children.get(d.path) || 0) !== d.childCount) {
      d.complete = false;
      if (!d.hasPolicyExcluded && !d.hasProtected) {
        d.hasPartialOmission = true;
      }
    }
  }
  let incomplete = false;
  for (const d of [...dirs.values()].reverse()) {
    d.directoryCount = d.cachedDirectories || d.directoryCount || 1;
    if (!d.complete) incomplete = true;
    const parent = dirs.get(path.dirname(d.path));
    if (parent && parent !== d) {
      parent.bytes += d.bytes;
      parent.fileCount += d.fileCount;
      parent.complete = parent.complete && d.complete;
      parent.estimated = Boolean(parent.estimated || d.estimated);
      parent.hasPolicyExcluded = Boolean(
        parent.hasPolicyExcluded || d.hasPolicyExcluded,
      );
      parent.hasProtected = Boolean(parent.hasProtected || d.hasProtected);
      parent.hasPartialOmission = Boolean(
        parent.hasPartialOmission || d.hasPartialOmission,
      );
      if (d.estimated) {
        const fallbackMs = Date.parse(startedAt);
        const parentMs = Date.parse(parent.measuredAt || startedAt);
        const childMs = Date.parse(d.measuredAt || startedAt);
        const minMs = Math.min(
          Number.isFinite(parentMs) ? parentMs : fallbackMs,
          Number.isFinite(childMs) ? childMs : fallbackMs,
        );
        if (Number.isFinite(minMs)) {
          parent.measuredAt = new Date(minMs).toISOString();
        }
      }
      parent.directoryCount = (parent.directoryCount || 1) + d.directoryCount;
    }
  }
  for (const d of dirs.values()) {
    const logicalBytes =
      Number.isSafeInteger(d.bytes) && d.bytes >= 0 ? d.bytes : null;
    const measuredAt =
      typeof d.measuredAt === "string" && d.measuredAt
        ? d.measuredAt
        : startedAt;
    const kind =
      logicalBytes === null
        ? "unknown"
        : d.estimated
          ? "cached"
          : d.complete === true &&
              !d.hasPolicyExcluded &&
              !d.hasProtected &&
              !d.hasPartialOmission
            ? "measured"
            : "lower-bound";
    d.sizeEvidence = {
      kind,
      logicalBytes,
      measuredAt: logicalBytes === null ? null : measuredAt,
    };
  }
  return incomplete;
}
