import { useEffect, useMemo, useRef, useState } from "react";
import {
  FolderOpen,
  HardDrive,
  LoaderCircle,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  TriangleAlert,
} from "lucide-react";
import { folderBytes } from "../folder-format";
import {
  preparationDeadline,
  summarizeRoutineRun,
} from "../../shared/routine-batch";
import { extractCleanupChanges } from "../../shared/routine-summaries";
import { latestChange } from "../../shared/cleanup-changes";
import {
  basename,
  date,
  type PersistedRoutineCandidate,
  type RoutineCandidate,
  type RoutineRun,
  type RoutineSummaryEntry,
  type SpaceBreakdown,
  type State,
} from "../types";

const ROUTINE_LABELS: Readonly<Record<string, string>> = {
  "unreal-ddc": "Unreal filesystem DDC",
  "nvidia-shaders": "NVIDIA shader cache reset",
  "generated-output": "Generated project output",
  "npm-cache": "npm content-cache maintenance",
  "gradle-cache": "Gradle cache retention",
  "pnpm-store": "pnpm store pruning",
  "npm-exec-cache": "npm execution-cache review",
  "directx-shaders": "Windows DirectX shader cache",
  "pip-cache": "pip cache maintenance",
  "nuget-http-cache": "NuGet HTTP-cache review",
  "engine-imports": "Unity and Godot generated imports",
  "linked-worktrees": "Preserved linked worktrees",
  "windows-temporary": "Windows temporary-data review",
  "unreal-zen": "Unreal Zen managed storage",
};

const IN_APP_ROUTINES = new Set([
  "generated-output",
  "engine-imports",
  "linked-worktrees",
]);

function statusLabel(status: string): string {
  if (status === "completed") return "Completed";
  if (status === "partial") return "Partial";
  if (status === "cancelled") return "Cancelled";
  if (status === "failed") return "Failed";
  return status;
}

function statusTone(status: string): string {
  if (status === "completed") return "completed";
  if (status === "partial" || status === "cancelled") return "partial";
  if (status === "failed") return "failed";
  return "neutral";
}

function isUnverifiedThresholdCandidate(
  candidate: PersistedRoutineCandidate | RoutineCandidate,
): boolean {
  const withEvidence = candidate as RoutineCandidate;
  return (
    withEvidence.classification === "unverified-lead" ||
    (withEvidence.sizeEvidence
      ? withEvidence.sizeEvidence.kind !== "measured"
      : Boolean(candidate.estimated) ||
        candidate.complete === false ||
        candidate.logicalBytes === null)
  );
}

function candidateModeLabel(
  routineId: string,
  candidate: PersistedRoutineCandidate | RoutineCandidate,
): { text: string; tone: string; eligibleInApp: boolean } {
  if (isUnverifiedThresholdCandidate(candidate)) {
    return {
      text: "Threshold unverified · Review only",
      tone: "review-only",
      eligibleInApp: false,
    };
  }
  if (
    IN_APP_ROUTINES.has(routineId) &&
    candidate.mode === "in-app" &&
    candidate.cleanupSupported === true &&
    !candidate.blockedReason
  ) {
    return { text: "In-app review", tone: "in-app", eligibleInApp: true };
  }
  if (candidate.mode === "guided" && !candidate.blockedReason) {
    return { text: "Guided maintenance", tone: "guided", eligibleInApp: false };
  }
  return { text: "Review only", tone: "review-only", eligibleInApp: false };
}

type LiveRoutineRun = {
  run: RoutineRun;
  receivedAt: number;
  preparationDeadline: number | null;
};

type BreakdownState =
  | "idle"
  | "loading"
  | "ready"
  | "missing"
  | "unreadable"
  | "error";

export function LandingSummary({
  state,
  api,
  selectedScanId,
  onSelectScanId,
  canScan,
  cleanupVersion,
  onNewScan,
  onExploreFolders,
  onOpenRoutines,
  onPrepareRoutine,
  notify,
}: {
  state: State;
  api: (url: string, body?: unknown) => Promise<any>;
  selectedScanId: string;
  onSelectScanId: (id: string) => void;
  canScan: boolean;
  cleanupVersion: number;
  onNewScan: () => void;
  onExploreFolders: (scanId: string) => void;
  onOpenRoutines: (
    routineId?: string,
    section?: "settings" | "guidance",
  ) => void;
  onPrepareRoutine: (request: { runId: string; candidateId: string }) => void;
  notify: (message: string) => void;
}) {
  const folderScans = useMemo(
    () => state.scans.filter((s) => s.operation === "folder-sizes"),
    [state.scans],
  );
  const selectedScan = useMemo(
    () =>
      folderScans.find((s) => s.id === selectedScanId) || folderScans[0] || null,
    [folderScans, selectedScanId],
  );

  const [breakdown, setBreakdown] = useState<SpaceBreakdown | null>(null);
  const [breakdownState, setBreakdownState] = useState<BreakdownState>("idle");
  const [breakdownMessage, setBreakdownMessage] = useState("");
  const [generatingScanId, setGeneratingScanId] = useState<string | null>(null);

  const [summaries, setSummaries] = useState<
    Record<string, RoutineSummaryEntry>
  >(() => state.routineSummaries || {});
  const [liveRuns, setLiveRuns] = useState<Record<string, LiveRoutineRun>>({});
  const [now, setNow] = useState(Date.now);
  const [recheckingId, setRecheckingId] = useState<string | null>(null);
  const [recheckErrors, setRecheckErrors] = useState<Record<string, string>>(
    {},
  );

  const mountedRef = useRef(true);
  const breakdownRequest = useRef(0);
  const breakdownPostSeq = useRef(0);
  const recheckSeq = useRef(0);
  const selectedScanIdRef = useRef(selectedScan?.id || "");
  selectedScanIdRef.current = selectedScan?.id || "";
  const cleanupVersionRef = useRef(cleanupVersion);
  cleanupVersionRef.current = cleanupVersion;
  const stateSummariesSig = JSON.stringify(state.routineSummaries ?? {});
  const prevStateSummariesSig = useRef<string | null>(null);
  const apiRef = useRef(api);
  apiRef.current = api;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Load compact <50 KB breakdown when selected scan changes or gains a breakdown.
  useEffect(() => {
    const reqId = ++breakdownRequest.current;
    if (!selectedScan) {
      setBreakdown(null);
      setBreakdownState("idle");
      setBreakdownMessage("");
      return;
    }
    if (selectedScan.hasBreakdown === false) {
      setBreakdown(null);
      setBreakdownState("missing");
      setBreakdownMessage("");
      return;
    }
    if (breakdownState === "ready" && breakdown?.scanId === selectedScan.id) {
      return;
    }
    setBreakdown(null);
    setBreakdownState("loading");
    setBreakdownMessage("");
    fetch(`/api/scans/${encodeURIComponent(selectedScan.id)}/breakdown`)
      .then(async (res) => {
        const data = await res.json().catch(() => ({}));
        if (!mountedRef.current || reqId !== breakdownRequest.current) return;
        if (res.ok) {
          setBreakdown(data as SpaceBreakdown);
          setBreakdownState("ready");
          return;
        }
        if (data?.code === "BREAKDOWN_NOT_GENERATED") {
          setBreakdownState("missing");
          setBreakdownMessage("");
          return;
        }
        if (data?.code === "BREAKDOWN_UNREADABLE") {
          setBreakdownState("unreadable");
          setBreakdownMessage(
            data?.error ||
              "Saved space breakdown is unreadable or unsupported. Generate it again.",
          );
          return;
        }
        setBreakdownState("error");
        setBreakdownMessage(
          data?.error || "Space breakdown could not be loaded.",
        );
      })
      .catch((e: Error) => {
        if (!mountedRef.current || reqId !== breakdownRequest.current) return;
        setBreakdownState("error");
        setBreakdownMessage(e.message || "Space breakdown could not be loaded.");
      });
  }, [selectedScan?.id, selectedScan?.hasBreakdown]);

  // Fetch /api/routines/summaries on mount and whenever cleanup completes or state changes.
  useEffect(() => {
    let live = true;
    const isInitial = prevStateSummariesSig.current === null;
    prevStateSummariesSig.current = stateSummariesSig;
    apiRef
      .current("routines/summaries")
      .then((data: { summaries?: Record<string, RoutineSummaryEntry> }) => {
        if (!live) return;
        if (data && typeof data.summaries === "object" && data.summaries) {
          setSummaries(data.summaries);
        } else if (!isInitial && state.routineSummaries) {
          setSummaries(state.routineSummaries);
        }
      })
      .catch(() => {
        if (live && state.routineSummaries) {
          setSummaries(state.routineSummaries);
        }
      });
    return () => {
      live = false;
    };
  }, [cleanupVersion, stateSummariesSig]);

  // Clear live session runs when selected scan changes or cleanup completes.
  useEffect(() => {
    recheckSeq.current++;
    setRecheckingId(null);
    setLiveRuns({});
    setRecheckErrors({});
  }, [selectedScanId, cleanupVersion]);

  // Preparation deadline expiration timer matching Routines.tsx.
  useEffect(() => {
    let timer: number | undefined;
    function update() {
      const current = Date.now();
      setNow(current);
      const deadlines = Object.values(liveRuns).flatMap((item) =>
        typeof item.preparationDeadline === "number" &&
        item.preparationDeadline > current
          ? [item.preparationDeadline]
          : [],
      );
      if (deadlines.length) {
        timer = window.setTimeout(
          update,
          Math.min(...deadlines) - current + 1,
        );
      }
    }
    update();
    return () => window.clearTimeout(timer);
  }, [liveRuns]);

  const generating = !!selectedScan && generatingScanId === selectedScan.id;

  async function generateBreakdown() {
    if (!selectedScan || generatingScanId === selectedScan.id) return;
    const targetScanId = selectedScan.id;
    const postSeq = ++breakdownPostSeq.current;
    setGeneratingScanId(targetScanId);
    setBreakdownMessage("");
    try {
      const generated: SpaceBreakdown = await api(
        `scans/${encodeURIComponent(targetScanId)}/breakdown`,
        {},
      );
      if (
        !mountedRef.current ||
        selectedScanIdRef.current !== targetScanId ||
        postSeq !== breakdownPostSeq.current
      ) {
        return;
      }
      ++breakdownRequest.current;
      setBreakdown(generated);
      setBreakdownState("ready");
      notify("Space breakdown generated");
    } catch (e) {
      if (
        !mountedRef.current ||
        selectedScanIdRef.current !== targetScanId ||
        postSeq !== breakdownPostSeq.current
      ) {
        return;
      }
      setBreakdownState("error");
      setBreakdownMessage((e as Error).message);
    } finally {
      if (mountedRef.current) {
        setGeneratingScanId((curr) => (curr === targetScanId ? null : curr));
      }
    }
  }

  async function handleRecheck(routineId: string) {
    if (
      recheckingId ||
      state.cleanupBusy ||
      state.job ||
      state.routines?.invalidPresets?.[routineId]
    ) {
      return;
    }
    const scanContextId = selectedScan?.id || "";
    const cleanupAtStart = cleanupVersionRef.current;
    const seq = ++recheckSeq.current;
    setRecheckingId(routineId);
    setRecheckErrors((prev) => {
      const next = { ...prev };
      delete next[routineId];
      return next;
    });
    try {
      const preset = state.routines?.presets?.[routineId];
      const run: RoutineRun = await api("routines/run", {
        routineId,
        ...(preset
          ? {
              parameters: {
                minimumBytes: preset.minimumBytes,
                minimumAgeDays: preset.minimumAgeDays,
                roots: preset.roots,
                policyVersion: preset.policyVersion,
              },
            }
          : {}),
        ...(scanContextId ? { scanId: scanContextId } : {}),
      });
      if (!mountedRef.current) return;
      if (
        selectedScanIdRef.current === scanContextId &&
        cleanupVersionRef.current === cleanupAtStart &&
        seq === recheckSeq.current
      ) {
        const receivedAt = Date.now();
        const deadline = preparationDeadline(run.checkedAt, receivedAt);
        setLiveRuns((prev) => ({
          ...prev,
          [routineId]: { run, receivedAt, preparationDeadline: deadline },
        }));
      }
      void api("routines/summaries")
        .then((data: { summaries?: Record<string, RoutineSummaryEntry> }) => {
          if (
            mountedRef.current &&
            cleanupVersionRef.current === cleanupAtStart &&
            data?.summaries
          ) {
            setSummaries(data.summaries);
          }
        })
        .catch(() => {});
    } catch (e) {
      if (
        mountedRef.current &&
        selectedScanIdRef.current === scanContextId &&
        cleanupVersionRef.current === cleanupAtStart &&
        seq === recheckSeq.current
      ) {
        setRecheckErrors((prev) => ({
          ...prev,
          [routineId]: (e as Error).message,
        }));
      }
    } finally {
      if (mountedRef.current) {
        setRecheckingId((curr) =>
          curr === routineId && seq === recheckSeq.current ? null : curr,
        );
      }
    }
  }

  const changedSinceScan = useMemo(() => {
    if (!breakdown) return false;
    const measured = Date.parse(breakdown.completedAt || breakdown.startedAt);
    if (!Number.isFinite(measured)) return false;
    const changes = extractCleanupChanges(state.cleanups);
    return latestChange(breakdown.root, changes) > measured;
  }, [breakdown, state.cleanups]);

  const sortedRoutineCards = useMemo(() => {
    const ids = new Set([
      ...Object.keys(summaries),
      ...Object.keys(liveRuns),
    ]);
    const items = [...ids].map((routineId) => {
      const persisted = summaries[routineId];
      const live = liveRuns[routineId];
      const liveFresh =
        !!live &&
        typeof live.preparationDeadline === "number" &&
        Number.isFinite(now) &&
        now < live.preparationDeadline;
      const liveSummary = liveFresh
        ? summarizeRoutineRun(live.run, Boolean(live.run.scanId))
        : null;
      const knownBytes = liveSummary
        ? liveSummary.knownBytes
        : persisted && persisted.invalidated === false
          ? persisted.summary.knownBytes
          : null;
      const checkedAt = liveFresh
        ? live.run.checkedAt
        : persisted?.checkedAt || live?.run.checkedAt || "";
      return {
        routineId,
        persisted,
        live,
        liveFresh,
        liveSummary,
        knownBytes,
        checkedAt,
      };
    });
    items.sort((a, b) => {
      const aKnown = a.knownBytes ?? -1;
      const bKnown = b.knownBytes ?? -1;
      if (bKnown !== aKnown) return bKnown - aKnown;
      const aTime = Date.parse(a.checkedAt) || 0;
      const bTime = Date.parse(b.checkedAt) || 0;
      if (bTime !== aTime) return bTime - aTime;
      return a.routineId.localeCompare(b.routineId);
    });
    return items;
  }, [summaries, liveRuns, now]);

  const barDenominator = useMemo(() => {
    if (!breakdown) return 1;
    if (
      breakdown.scopeKind === "drive-root" &&
      breakdown.volume.available &&
      breakdown.volume.usedBytes > 0
    ) {
      return Math.max(breakdown.volume.usedBytes, breakdown.totalBytes, 1);
    }
    return Math.max(breakdown.totalBytes, 1);
  }, [breakdown]);

  const routineBusy =
    Boolean(recheckingId) || state.cleanupBusy || Boolean(state.job);

  return (
    <div className="landing-split">
      <section className="panel landing-panel" aria-label="Drive Breakdown">
        <div className="panel-heading landing-panel-heading">
          <div>
            <span className="section-kicker">
              <HardDrive size={14} /> SPACE BREAKDOWN
            </span>
            <h2>Drive Breakdown</h2>
          </div>
          {folderScans.length > 0 && selectedScan && (
            <div className="landing-scan-select">
              <label className="sr-only" htmlFor="landing-scan-picker">
                Folder scan
              </label>
              <select
                id="landing-scan-picker"
                aria-label="Folder scan"
                value={selectedScan.id}
                onChange={(e) => onSelectScanId(e.target.value)}
              >
                {folderScans.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name} · {date(s.completedAt)} ({statusLabel(s.status)})
                  </option>
                ))}
              </select>
            </div>
          )}
        </div>

        {folderScans.length === 0 && (
          <div className="empty">
            <FolderOpen size={34} />
            <h3>No folder scans yet</h3>
            <p>
              Scan a folder or drive to see the top non-overlapping directories
              and compare counted bytes against volume usage.
            </p>
            <button
              className="primary"
              disabled={!canScan}
              onClick={onNewScan}
            >
              Scan a folder
            </button>
          </div>
        )}

        {selectedScan && breakdownState === "loading" && (
          <div className="empty" role="status">
            <LoaderCircle className="spin" size={26} />
            <p>Loading space breakdown…</p>
          </div>
        )}

        {selectedScan &&
          (breakdownState === "missing" ||
            breakdownState === "unreadable" ||
            breakdownState === "error") && (
            <div className="landing-body">
              <div className="landing-meta-bar">
                <div className="landing-meta-row">
                  <code>{selectedScan.root}</code>
                  <div className="landing-badges">
                    <span
                      className={`landing-badge ${statusTone(selectedScan.status)}`}
                    >
                      {statusLabel(selectedScan.status)}
                    </span>
                  </div>
                </div>
                <p className="landing-meta-sub">
                  Scanned{" "}
                  <time dateTime={selectedScan.completedAt}>
                    {date(selectedScan.completedAt)}
                  </time>{" "}
                  · {folderBytes(selectedScan.totalBytes)} counted logical bytes
                </p>
              </div>
              <div
                className={
                  breakdownState === "missing" ? "alert" : "alert error"
                }
                role={breakdownState === "missing" ? "status" : "alert"}
              >
                <TriangleAlert size={17} />
                <span>
                  {breakdownState === "missing"
                    ? "Space breakdown has not been generated for this saved scan."
                    : breakdownMessage ||
                      "Saved space breakdown is unreadable or unsupported. Generate it again."}
                </span>
              </div>
              <p className="landing-disclosure">
                Generating a compact breakdown reads the saved scan in a
                background worker without loading the full folder tree into the
                browser.
              </p>
              <div className="landing-footer-actions">
                <button
                  className="primary small"
                  disabled={generating}
                  onClick={() => void generateBreakdown()}
                >
                  {generating ? (
                    <LoaderCircle className="spin" size={14} />
                  ) : (
                    <RefreshCw size={14} />
                  )}
                  {generating
                    ? "Generating breakdown…"
                    : "Generate breakdown from saved scan"}
                </button>
                <button
                  className="secondary small"
                  onClick={() => onExploreFolders(selectedScan.id)}
                >
                  Explore in Folders
                </button>
              </div>
            </div>
          )}

        {selectedScan && breakdownState === "ready" && breakdown && (
          <div className="landing-body">
            <div className="landing-meta-bar">
              <div className="landing-meta-row">
                <code>{breakdown.root}</code>
                <div className="landing-badges">
                  <span
                    className={`landing-badge ${statusTone(breakdown.status)}`}
                  >
                    {statusLabel(breakdown.status)}
                  </span>
                  {breakdown.estimated && (
                    <span className="landing-badge estimated">Estimated</span>
                  )}
                </div>
              </div>
              <p className="landing-meta-sub">
                Scanned{" "}
                <time dateTime={breakdown.completedAt}>
                  {date(breakdown.completedAt)}
                </time>{" "}
                · {breakdown.fileCount.toLocaleString()} files ·{" "}
                {breakdown.directoryCount.toLocaleString()} directories
              </p>
              <p className="landing-disclosure">
                Logical file-entry sizes; not measured physical savings.
                Non-overlapping directories are never double-counted.
              </p>
            </div>

            {changedSinceScan && (
              <div className="alert" role="status">
                <TriangleAlert size={16} />
                <span>
                  Cleanup changed this area after the scan. Run another scan for
                  current sizes.
                </span>
              </div>
            )}

            <div className="landing-volume-block">
              {breakdown.scopeKind === "drive-root" &&
              breakdown.volume.available ? (
                <>
                  <div className="landing-metrics">
                    <div className="landing-metric">
                      <span>Volume used</span>
                      <strong>{folderBytes(breakdown.volume.usedBytes)}</strong>
                      <small>
                        {breakdown.volume.source === "get-volume"
                          ? "Get-Volume"
                          : "Saved scan disk"}{" "}
                        · {date(breakdown.volume.measuredAt)}
                      </small>
                    </div>
                    <div className="landing-metric">
                      <span>Counted in scan</span>
                      <strong>{folderBytes(breakdown.totalBytes)}</strong>
                      <small>Logical file-entry total</small>
                    </div>
                    <div className="landing-metric">
                      <span>Drive capacity</span>
                      <strong>{folderBytes(breakdown.volume.totalBytes)}</strong>
                      <small>
                        {folderBytes(breakdown.volume.freeBytes)} free
                      </small>
                    </div>
                  </div>
                  <div
                    className={`landing-gap-box ${
                      breakdown.gap.available &&
                      breakdown.gap.logicalExceedsVolumeUsed
                        ? "warning"
                        : ""
                    }`}
                  >
                    <div className="landing-gap-header">
                      <strong>Unaccounted / System / Access-denied</strong>
                      {breakdown.gap.available &&
                        !breakdown.gap.logicalExceedsVolumeUsed && (
                          <b>{folderBytes(breakdown.gap.unaccountedBytes)}</b>
                        )}
                      {breakdown.gap.available &&
                        breakdown.gap.logicalExceedsVolumeUsed && (
                          <span className="landing-badge estimated">
                            Logical exceeds used (+
                            {folderBytes(
                              Math.abs(breakdown.gap.signedDifferenceBytes),
                            )}
                            )
                          </span>
                        )}
                    </div>
                    <p>{breakdown.gap.reason}</p>
                  </div>
                </>
              ) : (
                <div className="landing-gap-box">
                  <div className="landing-gap-header">
                    <strong>Unaccounted / System / Access-denied</strong>
                    <span className="landing-metric-inline">
                      Counted in scan: {folderBytes(breakdown.totalBytes)}
                    </span>
                  </div>
                  <p>{breakdown.gap.reason}</p>
                  {breakdown.scopeKind === "drive-root" &&
                    !breakdown.volume.available &&
                    breakdown.volume.reason !== breakdown.gap.reason && (
                      <p>{breakdown.volume.reason}</p>
                    )}
                </div>
              )}
            </div>

            <div className="landing-dirs">
              <div className="landing-section-head">
                <h3>Top non-overlapping directories</h3>
                {breakdown.truncated && (
                  <span className="landing-badge estimated">
                    Truncated to fit 50 KB
                  </span>
                )}
              </div>
              {breakdown.topDirectories.length === 0 ? (
                <p className="landing-disclosure">
                  No subdirectories with positive counted bytes were recorded in
                  this scan.
                </p>
              ) : (
                <ul className="landing-dir-list">
                  {breakdown.topDirectories.map((dir) => {
                    const pct = Math.min(
                      100,
                      Math.max(1, (dir.bytes / barDenominator) * 100),
                    );
                    return (
                      <li className="landing-dir-row" key={dir.path}>
                        <div className="landing-dir-top">
                          <div className="landing-dir-title">
                            <strong>{dir.name}</strong>
                            {dir.estimated && (
                              <span className="landing-badge estimated">
                                Estimated
                              </span>
                            )}
                            {!dir.complete && (
                              <span className="landing-badge partial">
                                Incomplete
                              </span>
                            )}
                          </div>
                          <b className="landing-dir-bytes">
                            {folderBytes(dir.bytes)}
                          </b>
                        </div>
                        <code className="landing-dir-path">{dir.path}</code>
                        <div className="landing-dir-meta">
                          <span>
                            {dir.fileCount.toLocaleString()} files · Measured{" "}
                            {date(dir.measuredAt)}
                          </span>
                        </div>
                        <div className="folder-relative-size" aria-hidden="true">
                          <span style={{ width: `${pct}%` }} />
                        </div>
                      </li>
                    );
                  })}
                  {typeof breakdown.otherCountedBytes === "number" &&
                    breakdown.otherCountedBytes > 0 && (
                      <li className="landing-dir-row other-row">
                        <div className="landing-dir-top">
                          <strong>Other counted folders &amp; root files</strong>
                          <b className="landing-dir-bytes">
                            {folderBytes(breakdown.otherCountedBytes)}
                          </b>
                        </div>
                        <p className="landing-dir-meta">
                          Remainder of counted logical bytes outside the top{" "}
                          {breakdown.topDirectories.length} directories
                        </p>
                      </li>
                    )}
                </ul>
              )}
              {breakdown.notices.length > 0 && (
                <ul className="landing-notices">
                  {breakdown.notices.map((notice) => (
                    <li key={notice}>{notice}</li>
                  ))}
                </ul>
              )}
            </div>

            <div className="landing-footer-actions">
              <button
                className="primary small"
                onClick={() => onExploreFolders(breakdown.scanId)}
              >
                Explore in Folders
              </button>
              <button
                className="secondary small"
                disabled={!canScan}
                onClick={onNewScan}
              >
                New scan
              </button>
            </div>
          </div>
        )}
      </section>

      <section
        className="panel landing-panel"
        aria-label="Last Checked Candidates"
      >
        <div className="panel-heading landing-panel-heading">
          <div>
            <span className="section-kicker">
              <ShieldCheck size={14} /> ROUTINE SUMMARIES
            </span>
            <h2>Last Checked Candidates</h2>
          </div>
          <button
            className="secondary small"
            onClick={() => onOpenRoutines()}
          >
            Open Routines
          </button>
        </div>

        {sortedRoutineCards.length === 0 ? (
          <div className="empty">
            <ShieldCheck size={34} />
            <h3>No routine checks recorded yet</h3>
            <p>
              Run routine checks in Routines to keep dated, read-only candidate
              summaries here. Saved candidates cannot be deleted until
              re-checked.
            </p>
            <button className="primary" onClick={() => onOpenRoutines()}>
              Open Routines
            </button>
          </div>
        ) : (
          <div className="landing-body">
            <p className="landing-disclosure">
              Recorded logical sizes · never added into a grand total.
            </p>
            <div className="landing-routine-list">
              {sortedRoutineCards.map((card) => {
                const {
                  routineId,
                  persisted,
                  live,
                  liveFresh,
                  liveSummary,
                  knownBytes,
                  checkedAt,
                } = card;
                const label = ROUTINE_LABELS[routineId] || routineId;
                const invalidPreset =
                  state.routines?.invalidPresets?.[routineId];
                const isInvalidated =
                  !liveFresh && persisted?.invalidated === true;
                const coverageComplete = liveFresh
                  ? live!.run.coverage.complete
                  : persisted && persisted.invalidated === false
                    ? persisted.summary.coverage.complete
                    : false;
                const coverageChecked = liveFresh
                  ? live!.run.coverage.checkedDirectories
                  : persisted && persisted.invalidated === false
                    ? persisted.summary.coverage.checkedDirectories
                    : 0;
                const coverageTotal = liveFresh
                  ? live!.run.coverage.candidateCount
                  : persisted && persisted.invalidated === false
                    ? persisted.summary.coverage.candidateCount
                    : 0;
                const estimated = liveFresh
                  ? Boolean(liveSummary?.estimated)
                  : persisted && persisted.invalidated === false
                    ? persisted.summary.estimated
                    : false;
                const activeScanId = liveFresh
                  ? live!.run.scanId
                  : persisted?.scanId;
                const candidates: (
                  | PersistedRoutineCandidate
                  | RoutineCandidate
                )[] = liveFresh
                  ? live!.run.candidates
                  : persisted && persisted.invalidated === false
                    ? persisted.candidates
                    : [];
                const truncatedCount =
                  !liveFresh && persisted && persisted.invalidated === false
                    ? persisted.truncatedCandidateCount
                    : 0;
                const recheckingThis = recheckingId === routineId;

                return (
                  <article
                    className={`landing-routine-card ${isInvalidated ? "invalidated" : ""}`}
                    data-landing-routine={routineId}
                    key={routineId}
                  >
                    <div className="landing-routine-header">
                      <div>
                        <h3>{label}</h3>
                        <p className="landing-routine-meta">
                          Checked{" "}
                          <time dateTime={checkedAt}>{date(checkedAt)}</time>
                          {!isInvalidated && (
                            <>
                              {" "}
                              ·{" "}
                              {coverageComplete
                                ? "Complete discovery"
                                : "Partial discovery"}{" "}
                              ({coverageChecked}/{coverageTotal})
                            </>
                          )}
                          {activeScanId &&
                            selectedScan &&
                            activeScanId !== selectedScan.id &&
                            " · Checked against another scan"}
                        </p>
                      </div>
                      <span
                        className={`landing-badge ${
                          liveFresh
                            ? "completed"
                            : isInvalidated
                              ? "failed"
                              : coverageComplete
                                ? "neutral"
                                : "partial"
                        }`}
                      >
                        {liveFresh
                          ? "Live check"
                          : isInvalidated
                            ? "Invalidated"
                            : coverageComplete
                              ? "Saved summary"
                              : "Partial discovery"}
                      </span>
                    </div>

                    {liveFresh ? (
                      <p className="landing-proof-banner active">
                        Fresh server check active. Eligible folders can be
                        reviewed for cleanup before the 5-minute deadline
                        expires.
                      </p>
                    ) : (
                      !isInvalidated && (
                        <p className="landing-proof-banner">
                          Saved summary is read-only. Re-check before reviewing
                          cleanup.
                        </p>
                      )
                    )}

                    {invalidPreset && (
                      <div className="alert error" role="alert">
                        <ShieldAlert size={16} />
                        <span>
                          Saved preset needs correction: {invalidPreset.error}
                        </span>
                      </div>
                    )}

                    {isInvalidated && persisted?.invalidated === true && (
                      <div className="alert" role="status">
                        <TriangleAlert size={16} />
                        <span>
                          Invalidated after cleanup of{" "}
                          {persisted.invalidatedByPath || "overlapping folder"}{" "}
                          ({date(persisted.invalidatedAt)}) — re-check required
                        </span>
                      </div>
                    )}

                    {recheckErrors[routineId] && (
                      <div className="alert error" role="alert">
                        <TriangleAlert size={16} />
                        <span>{recheckErrors[routineId]}</span>
                      </div>
                    )}

                    {!isInvalidated && (
                      <>
                        <div className="landing-routine-total">
                          <strong>
                            {knownBytes === null
                              ? "Size unknown"
                              : `${estimated ? "≈ " : ""}${folderBytes(knownBytes)} recorded`}
                          </strong>
                          <span>
                            {candidates.length} listed
                            {truncatedCount > 0
                              ? ` (+${truncatedCount} more in Routines)`
                              : ""}
                          </span>
                        </div>

                        {candidates.length === 0 ? (
                          <p className="landing-disclosure">
                            No matching candidates under saved filters.
                          </p>
                        ) : (
                          <ul className="landing-candidate-list">
                            {candidates.map((candidate, index) => {
                              const modeInfo = candidateModeLabel(
                                routineId,
                                candidate,
                              );
                              const liveCandidateId =
                                liveFresh && "id" in candidate
                                  ? candidate.id
                                  : undefined;
                              return (
                                <li
                                  className="landing-candidate-row"
                                  key={`${candidate.path}-${index}`}
                                >
                                  <div className="landing-candidate-top">
                                    <div className="landing-candidate-title">
                                      <strong>
                                        {candidate.label ||
                                          basename(candidate.path)}
                                      </strong>
                                      <span
                                        className={`routine-mode ${modeInfo.tone}`}
                                      >
                                        {modeInfo.text}
                                      </span>
                                    </div>
                                    <b className="landing-dir-bytes">
                                      {candidate.logicalBytes === null
                                        ? "Size unknown"
                                        : `${candidate.estimated ? "≈ " : ""}${folderBytes(candidate.logicalBytes)}`}
                                    </b>
                                  </div>
                                  <code className="landing-dir-path">
                                    {candidate.path}
                                  </code>
                                  <p className="landing-candidate-reason">
                                    {candidate.blockedReason || candidate.reason}
                                  </p>
                                  {liveFresh &&
                                    modeInfo.eligibleInApp &&
                                    !isUnverifiedThresholdCandidate(candidate) &&
                                    liveCandidateId && (
                                      <div className="landing-candidate-actions">
                                        <button
                                          className="secondary small"
                                          disabled={routineBusy || !liveFresh}
                                          onClick={() =>
                                            onPrepareRoutine({
                                              runId: live!.run.id,
                                              candidateId: liveCandidateId,
                                            })
                                          }
                                        >
                                          Review cleanup
                                        </button>
                                      </div>
                                    )}
                                  {!modeInfo.eligibleInApp &&
                                    candidate.mode === "guided" && (
                                      <div className="landing-candidate-actions">
                                        <button
                                          className="secondary small"
                                          onClick={() =>
                                            onOpenRoutines(
                                              routineId,
                                              "guidance",
                                            )
                                          }
                                        >
                                          Open in Routines
                                        </button>
                                      </div>
                                    )}
                                </li>
                              );
                            })}
                          </ul>
                        )}
                      </>
                    )}

                    <div className="landing-routine-actions">
                      <button
                        className="secondary small"
                        disabled={Boolean(invalidPreset) || routineBusy}
                        onClick={() => void handleRecheck(routineId)}
                      >
                        {recheckingThis ? (
                          <LoaderCircle className="spin" size={14} />
                        ) : (
                          <RefreshCw size={14} />
                        )}
                        {recheckingThis ? "Checking…" : "Re-check"}
                      </button>
                      {invalidPreset ? (
                        <button
                          className="primary small"
                          onClick={() =>
                            onOpenRoutines(routineId, "settings")
                          }
                        >
                          Fix settings
                        </button>
                      ) : (
                        <button
                          className="secondary small"
                          onClick={() => onOpenRoutines(routineId)}
                        >
                          Open in Routines
                        </button>
                      )}
                    </div>
                  </article>
                );
              })}
            </div>
          </div>
        )}
      </section>
    </div>
  );
}
