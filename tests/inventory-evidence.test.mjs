import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  isValidIsoDate,
  classifyThresholdEvidence,
  adaptLegacyReportEvidence,
  adaptLegacyDirectoryEvidence,
  MAX_OMISSION_DETAILS,
} from "../shared/inventory-evidence.ts";

function sha256Json(value) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

test("isValidIsoDate validates calendar dates, time bounds, offsets, and rejects malformed inputs", () => {
  for (const valid of [
    "2026-11-02T12:00:00Z",
    "2026-11-02T12:00:00.123Z",
    "2024-02-29T23:59:59Z",
    "2000-02-29T00:00:00.000Z",
    "2026-01-01T00:00:00+05:30",
    "2026-12-31T23:59:59-08:00",
  ]) {
    assert.equal(isValidIsoDate(valid), true, `Expected valid: ${valid}`);
  }

  for (const invalid of [
    "2026-02-30T12:00:00Z",
    "2025-02-29T12:00:00Z",
    "2100-02-29T12:00:00Z",
    "2026-04-31T00:00:00Z",
    "2026-13-01T00:00:00Z",
    "2026-00-01T00:00:00Z",
    "2026-02-01T24:00:00Z",
    "2026-02-01T12:60:00Z",
    "2026-02-01T12:00:60Z",
    "2026-02-01T12:00:00+24:00",
    "2026-02-01T12:00:00.",
    "2026-02-01",
    " 2026-11-02T12:00:00Z",
    "2026-11-02T12:00:00Z ",
    "not a date",
    "",
    null,
    undefined,
    12345,
    NaN,
    {},
    new Date(),
  ]) {
    assert.equal(
      isValidIsoDate(invalid),
      false,
      `Expected invalid: ${String(invalid)}`,
    );
  }
});

test("classifyThresholdEvidence enforces strict measured matching and preserves uncertain leads even below threshold", () => {
  const sourceAt = "2026-11-01T10:00:00.000Z";
  const measuredAt = "2026-10-31T09:00:00.000Z";

  // Measured strictly above threshold -> qualified-match
  const above = classifyThresholdEvidence(
    { kind: "measured", logicalBytes: 200, measuredAt },
    100,
    { sourceInventoryAt: sourceAt },
  );
  assert.deepEqual(above, {
    classification: "qualified-match",
    label: "Recorded match",
    reviewOnly: false,
    sourceInventoryAt: sourceAt,
  });

  // Exact 100/measured at threshold 100 is NOT a strict match -> no-recorded-match
  const exact = classifyThresholdEvidence(
    { kind: "measured", logicalBytes: 100, measuredAt },
    100,
    { sourceInventoryAt: sourceAt },
  );
  assert.deepEqual(exact, {
    classification: "no-recorded-match",
    label: "No recorded match",
    reviewOnly: false,
    sourceInventoryAt: sourceAt,
  });

  // Old complete 10 at threshold 100 -> dated No recorded match
  const below = classifyThresholdEvidence(
    { kind: "measured", logicalBytes: 10, measuredAt },
    100,
    { sourceInventoryAt: sourceAt },
  );
  assert.deepEqual(below, {
    classification: "no-recorded-match",
    label: "No recorded match",
    reviewOnly: false,
    sourceInventoryAt: sourceAt,
  });

  // Recorded 10/incomplete (lower-bound), cached, and unknown at threshold 100 -> unverified-lead, reviewOnly: true
  for (const kind of ["lower-bound", "cached", "unknown"]) {
    for (const logicalBytes of [0, 10, 100, 200, null]) {
      if (kind !== "unknown" && logicalBytes === null) continue;
      const result = classifyThresholdEvidence(
        { kind, logicalBytes, measuredAt },
        100,
        { sourceInventoryAt: sourceAt },
      );
      assert.deepEqual(result, {
        classification: "unverified-lead",
        label: "Threshold unverified · Review only",
        reviewOnly: true,
        sourceInventoryAt: sourceAt,
      });
    }
  }

  // Invalid logicalBytes on measured or invalid minimumBytes or malformed sourceInventoryAt degrade safely
  assert.deepEqual(
    classifyThresholdEvidence(
      { kind: "measured", logicalBytes: null, measuredAt },
      100,
      { sourceInventoryAt: "2026-02-30T12:00:00Z" },
    ),
    {
      classification: "unverified-lead",
      label: "Threshold unverified · Review only",
      reviewOnly: true,
      sourceInventoryAt: null,
    },
  );
  assert.equal(
    classifyThresholdEvidence(
      { kind: "measured", logicalBytes: 200, measuredAt },
      -1,
    ).classification,
    "unverified-lead",
  );
  assert.equal(
    classifyThresholdEvidence(
      { kind: "measured", logicalBytes: 100.5, measuredAt },
      10,
    ).classification,
    "unverified-lead",
  );
});

test("adaptLegacyReportEvidence separates lifecycle, coverage omissions, freshness, and sizeEvidence without mutating input", () => {
  const completedAt = "2026-11-02T12:00:00.000Z";
  const cacheDate = "2026-11-01T12:00:00.000Z";

  // 1. Clean complete report
  const cleanReport = {
    id: "scan-1",
    root: "C:\\fixture",
    status: "completed",
    startedAt: "2026-11-02T11:59:00.000Z",
    completedAt,
    totalBytes: 3000,
    folderSizing: {
      accountingVersion: 2,
      scopeComplete: true,
      estimated: false,
    },
    skipped: [],
    errors: [],
    notices: [],
  };
  const beforeHash = sha256Json(cleanReport);
  const cleanEvidence = adaptLegacyReportEvidence(cleanReport);
  assert.equal(sha256Json(cleanReport), beforeHash);
  assert.equal(cleanEvidence.lifecycle, "completed");
  assert.equal(cleanEvidence.coverage.status, "complete");
  assert.deepEqual(cleanEvidence.coverage.omissions, {
    policyExcluded: 0,
    protected: 0,
    unavailable: 0,
    changed: 0,
    limited: 0,
  });
  assert.deepEqual(cleanEvidence.freshness, {
    kind: "fresh",
    measuredAt: completedAt,
    sourceInventoryAt: completedAt,
    checkedAt: null,
  });
  assert.equal("checkAt" in cleanEvidence.freshness, false);
  assert.deepEqual(cleanEvidence.sizeEvidence, {
    kind: "measured",
    logicalBytes: 3000,
    measuredAt: completedAt,
  });

  // 2. Clean legacy cached run (status === "partial", estimated: true, zero errors)
  const cachedReport = {
    root: "C:\\fixture",
    status: "partial",
    completedAt,
    totalBytes: 1010,
    folderSizing: {
      accountingVersion: 2,
      scopeComplete: false,
      estimated: true,
      cachedBranchCount: 2,
      prunedDirectoryCount: 5,
      freshFileCount: 0,
      visitedDirectoryCount: 0,
      cacheDate,
    },
    skipped: [],
    errors: [],
  };
  const cachedEvidence = adaptLegacyReportEvidence(cachedReport);
  assert.equal(cachedEvidence.lifecycle, "completed");
  assert.equal(cachedEvidence.coverage.status, "partial");
  assert.equal(cachedEvidence.coverage.omissions.limited, 2);
  assert.deepEqual(cachedEvidence.freshness, {
    kind: "cached",
    measuredAt: cacheDate,
    sourceInventoryAt: completedAt,
    checkedAt: null,
  });
  assert.deepEqual(cachedEvidence.sizeEvidence, {
    kind: "cached",
    logicalBytes: 1010,
    measuredAt: cacheDate,
  });

  // Mixed cached + fresh report
  const mixedEvidence = adaptLegacyReportEvidence({
    ...cachedReport,
    folderSizing: {
      ...cachedReport.folderSizing,
      freshFileCount: 12,
      visitedDirectoryCount: 4,
    },
  });
  assert.equal(mixedEvidence.freshness.kind, "mixed");
  assert.equal(mixedEvidence.sizeEvidence.kind, "cached");

  // 3. Policy-excluded / protected omissions keep coverage.status "complete" while sizeEvidence stays "lower-bound"
  const policyOnlyEvidence = adaptLegacyReportEvidence({
    root: "C:\\fixture",
    status: "partial",
    completedAt,
    totalBytes: 5000,
    folderSizing: {
      accountingVersion: 2,
      scopeComplete: false,
      estimated: false,
    },
    skipped: [
      { path: "C:\\fixture\\System Volume Information", reason: "Protected system folder" },
      { path: "C:\\fixture\\node_modules", reason: "Your exclusion" },
      { path: "C:\\fixture\\OneDrive", reason: "Cloud folder excluded" },
      { path: "C:\\fixture\\link", reason: "Link, offline file or cloud placeholder" },
    ],
    errors: [],
  });
  assert.equal(policyOnlyEvidence.lifecycle, "completed");
  assert.equal(policyOnlyEvidence.coverage.status, "complete");
  assert.deepEqual(policyOnlyEvidence.coverage.omissions, {
    policyExcluded: 3,
    protected: 1,
    unavailable: 0,
    changed: 0,
    limited: 0,
  });
  assert.equal(policyOnlyEvidence.sizeEvidence.kind, "lower-bound");

  // 4. Unrecognized skipped reasons and errors degrade coverage to partial
  const errorEvidence = adaptLegacyReportEvidence({
    root: "C:\\fixture",
    status: "partial",
    completedAt,
    totalBytes: 900,
    folderSizing: { scopeComplete: false, estimated: false },
    skipped: [{ path: "C:\\fixture\\weird", reason: "unrecognized failure" }],
    errors: [
      { path: "C:\\fixture\\locked", reason: "Access denied" },
      {
        path: "C:\\fixture\\active",
        reason: "Folder entries changed while counting; refresh this branch.",
      },
    ],
  });
  assert.equal(errorEvidence.coverage.status, "partial");
  assert.equal(errorEvidence.coverage.omissions.unavailable, 2);
  assert.equal(errorEvidence.coverage.omissions.changed, 1);
  assert.equal(errorEvidence.sizeEvidence.kind, "lower-bound");

  // 5. Cancelled and failed runs
  const cancelledEvidence = adaptLegacyReportEvidence({
    root: "C:\\fixture",
    status: "cancelled",
    completedAt,
    totalBytes: 400,
    folderSizing: { scopeComplete: false, estimated: false },
    skipped: [],
    errors: [],
  });
  assert.equal(cancelledEvidence.lifecycle, "cancelled");
  assert.equal(cancelledEvidence.coverage.status, "partial");
  assert.equal(cancelledEvidence.coverage.omissions.limited, 1);
  assert.equal(cancelledEvidence.sizeEvidence.kind, "lower-bound");

  const failedEvidence = adaptLegacyReportEvidence({
    root: "C:\\fixture",
    status: "failed",
    completedAt,
    totalBytes: 0,
    folderSizing: { scopeComplete: false, estimated: false },
    errors: [{ path: "C:\\fixture", reason: "Folder enumeration did not complete." }],
  });
  assert.equal(failedEvidence.lifecycle, "failed");
  assert.equal(failedEvidence.coverage.status, "partial");
  assert.equal(failedEvidence.sizeEvidence.kind, "unknown");
  assert.equal(failedEvidence.sizeEvidence.logicalBytes, null);

  // 6. Contradictory and missing fields degrade cleanly
  const contradictory = adaptLegacyReportEvidence({
    root: "C:\\fixture",
    status: "completed",
    completedAt,
    totalBytes: 500,
    folderSizing: { scopeComplete: false, estimated: false },
    skipped: [],
    errors: [],
  });
  assert.equal(contradictory.coverage.status, "partial");
  assert.equal(contradictory.sizeEvidence.kind, "lower-bound");

  const missingFolderSizing = adaptLegacyReportEvidence({
    root: "C:\\fixture",
    status: "completed",
    completedAt,
    totalBytes: 500,
  });
  assert.equal(missingFolderSizing.coverage.status, "unknown");
  assert.equal(missingFolderSizing.freshness.kind, "unknown");
  assert.equal(missingFolderSizing.sizeEvidence.kind, "unknown");

  const malformedDates = adaptLegacyReportEvidence({
    root: "C:\\fixture",
    status: "completed",
    completedAt: "2026-02-30T12:00:00Z",
    totalBytes: 500,
    folderSizing: { scopeComplete: true, estimated: false },
  });
  assert.equal(malformedDates.freshness.kind, "unknown");
  assert.equal(malformedDates.freshness.measuredAt, null);
  assert.equal(malformedDates.freshness.sourceInventoryAt, null);
  assert.equal(malformedDates.sizeEvidence.kind, "unknown");
  assert.equal(malformedDates.sizeEvidence.logicalBytes, null);

  // 7. Truncation of omission details sets omittedDetailCount
  const manySkipped = Array.from({ length: MAX_OMISSION_DETAILS + 5 }, (_, i) => ({
    path: `C:\\fixture\\skip-${i}`,
    reason: "Your exclusion",
  }));
  const truncated = adaptLegacyReportEvidence({
    root: "C:\\fixture",
    status: "partial",
    completedAt,
    totalBytes: 100,
    folderSizing: { scopeComplete: false, estimated: false },
    skipped: manySkipped,
  });
  assert.equal(truncated.coverage.details.length, MAX_OMISSION_DETAILS);
  assert.equal(truncated.coverage.omittedDetailCount, 5);
  assert.equal(truncated.coverage.omissions.policyExcluded, MAX_OMISSION_DETAILS + 5);
});

test("adaptLegacyDirectoryEvidence distinguishes containing omissions, preserves three independent dates, and guards invalid inputs", () => {
  const reportCompletedAt = "2026-11-02T12:00:00.000Z";
  const branchMeasuredAt = "2026-11-01T08:30:00.000Z";
  const routineCheckedAt = "2026-11-03T15:45:00.000Z";

  const report = {
    root: "C:\\fixture",
    status: "partial",
    completedAt: reportCompletedAt,
    folderSizing: { scopeComplete: false, estimated: false },
    skipped: [
      { path: "C:\\fixture\\proj-a\\node_modules", reason: "Your exclusion" },
    ],
    errors: [],
  };
  const reportHash = sha256Json(report);

  // Containing parent stays lower-bound even if legacy complete === true
  const parentDir = adaptLegacyDirectoryEvidence(
    {
      path: "C:\\fixture\\proj-a",
      bytes: 500,
      complete: true,
      estimated: false,
    },
    report,
  );
  assert.equal(parentDir.sizeEvidence.kind, "lower-bound");
  assert.equal(parentDir.sizeEvidence.logicalBytes, 500);
  assert.equal(parentDir.freshness.kind, "fresh");
  assert.equal(parentDir.freshness.sourceInventoryAt, reportCompletedAt);
  assert.equal(parentDir.freshness.checkedAt, null);
  assert.equal("checkAt" in parentDir.freshness, false);

  // Disjoint sibling without omissions is measured
  const siblingDir = adaptLegacyDirectoryEvidence(
    {
      path: "C:\\fixture\\proj-b",
      bytes: 500,
      complete: true,
      estimated: false,
    },
    report,
  );
  assert.equal(siblingDir.sizeEvidence.kind, "measured");
  assert.equal(siblingDir.freshness.kind, "fresh");

  // Recorded 10/incomplete at threshold 100 -> lower-bound -> unverified review-only
  const incompleteSmall = adaptLegacyDirectoryEvidence(
    {
      path: "C:\\fixture\\proj-b\\small",
      bytes: 10,
      complete: false,
      estimated: false,
    },
    report,
  );
  assert.equal(incompleteSmall.sizeEvidence.kind, "lower-bound");
  const smallClass = classifyThresholdEvidence(
    incompleteSmall.sizeEvidence,
    100,
    { sourceInventoryAt: incompleteSmall.freshness.sourceInventoryAt },
  );
  assert.deepEqual(smallClass, {
    classification: "unverified-lead",
    label: "Threshold unverified · Review only",
    reviewOnly: true,
    sourceInventoryAt: reportCompletedAt,
  });

  // Cached branch keeps its own measuredAt separate from sourceInventoryAt and checkedAt
  const cachedDir = adaptLegacyDirectoryEvidence(
    {
      path: "C:\\fixture\\proj-c",
      bytes: 150,
      complete: true,
      estimated: true,
      measuredAt: branchMeasuredAt,
    },
    report,
  );
  assert.equal(cachedDir.sizeEvidence.kind, "cached");
  assert.equal(cachedDir.sizeEvidence.measuredAt, branchMeasuredAt);
  assert.equal(cachedDir.freshness.kind, "cached");
  assert.equal(cachedDir.freshness.measuredAt, branchMeasuredAt);
  assert.equal(cachedDir.freshness.sourceInventoryAt, reportCompletedAt);
  assert.equal(cachedDir.freshness.checkedAt, null);
  assert.notEqual(branchMeasuredAt, reportCompletedAt);
  assert.notEqual(reportCompletedAt, routineCheckedAt);

  // Invalid / missing bytes -> unknown with null logicalBytes & null measuredAt
  for (const badBytes of [null, undefined, -1, 1.5, NaN, "100"]) {
    const unknownDir = adaptLegacyDirectoryEvidence(
      { path: "C:\\fixture\\bad", bytes: badBytes, complete: true },
      report,
    );
    assert.deepEqual(unknownDir.sizeEvidence, {
      kind: "unknown",
      logicalBytes: null,
      measuredAt: null,
    });
    assert.equal(unknownDir.freshness.kind, "unknown");
    assert.equal(unknownDir.freshness.checkedAt, null);
  }

  // Malformed explicit dir.measuredAt -> measuredAt: null, freshness.kind: "unknown"
  const badDateDir = adaptLegacyDirectoryEvidence(
    {
      path: "C:\\fixture\\bad-date",
      bytes: 200,
      complete: true,
      estimated: false,
      measuredAt: "2026-02-30T12:00:00Z",
    },
    report,
  );
  assert.equal(badDateDir.sizeEvidence.measuredAt, null);
  assert.equal(badDateDir.freshness.measuredAt, null);
  assert.equal(badDateDir.freshness.kind, "unknown");
  assert.equal(badDateDir.freshness.sourceInventoryAt, reportCompletedAt);

  // Verify input report was never mutated
  assert.equal(sha256Json(report), reportHash);
});
