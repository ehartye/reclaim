import { useEffect, useRef, useState } from "react";
import { ArrowUpRight, FolderGit2, RefreshCw } from "lucide-react";
import {
  classifyThresholdEvidence,
  isValidIsoDate,
} from "../../shared/inventory-evidence.ts";
import { basename } from "../types";
import type { IgnoredFolderResult, SizeEvidence } from "../types";
import { folderBytes } from "../folder-format";

export function IgnoredFolders({
  scanId,
  minimumBytes,
  query,
  valid,
  canScan = true,
  sourceInventoryAt: parentSourceInventoryAt,
  onRefreshInventory,
  onFind,
  onReveal,
  onPrepare,
}: {
  scanId: string;
  minimumBytes: number;
  query: string;
  valid: boolean;
  canScan?: boolean;
  sourceInventoryAt?: string | null;
  onRefreshInventory?: () => void;
  onFind: (minimumBytes: number) => Promise<IgnoredFolderResult>;
  onReveal: (path: string) => void;
  onPrepare?: (request: { scanId: string; directoryPath: string }) => void;
}) {
  const [result, setResult] = useState<IgnoredFolderResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [limit, setLimit] = useState(50);
  const revision = useRef(0);
  async function run() {
    if (!valid) return;
    const current = ++revision.current;
    setBusy(true);
    setError("");
    try {
      const next = await onFind(minimumBytes);
      if (revision.current === current) {
        setResult(next);
        setLimit(50);
      }
    } catch (e) {
      if (revision.current === current) setError((e as Error).message);
    } finally {
      if (revision.current === current) setBusy(false);
    }
  }
  useEffect(() => {
    void run();
    return () => {
      revision.current++;
    };
  }, [scanId]);
  const stale = result && result.minimumBytes !== minimumBytes;
  const targets =
    result?.targets.filter((item) =>
      item.path.toLowerCase().includes(query.trim().toLowerCase()),
    ) || [];
  const sourceInventoryAt = isValidIsoDate(result?.sourceInventoryAt)
    ? result!.sourceInventoryAt!
    : isValidIsoDate(result?.freshness?.sourceInventoryAt)
      ? result!.freshness!.sourceInventoryAt!
      : isValidIsoDate(result?.recordedAt)
        ? result!.recordedAt
        : isValidIsoDate(parentSourceInventoryAt)
          ? parentSourceInventoryAt
          : null;

  const classified = targets.map((item) => {
    const sizeEvidence: SizeEvidence =
      item.sizeEvidence && typeof item.sizeEvidence === "object"
        ? item.sizeEvidence
        : {
            kind:
              typeof item.bytes !== "number"
                ? "unknown"
                : item.estimated
                  ? "cached"
                  : item.complete === false
                    ? "lower-bound"
                    : "measured",
            logicalBytes: typeof item.bytes === "number" ? item.bytes : null,
            measuredAt: isValidIsoDate(item.measuredAt)
              ? item.measuredAt
              : sourceInventoryAt,
          };
    const threshold = classifyThresholdEvidence(
      sizeEvidence,
      result?.minimumBytes ?? minimumBytes,
      { sourceInventoryAt },
    );
    const classification = item.classification ?? threshold.classification;
    return {
      item,
      sizeEvidence,
      classification,
      unverifiedLead: classification === "unverified-lead",
    };
  });
  const matchedCount = classified.filter(
    (entry) => entry.classification === "qualified-match",
  ).length;
  const unverifiedLeadCount = classified.filter(
    (entry) => entry.unverifiedLead,
  ).length;
  const knownTotalBytes = classified.reduce(
    (total, entry) =>
      typeof entry.sizeEvidence.logicalBytes === "number"
        ? total + entry.sizeEvidence.logicalBytes
        : total,
    0,
  );

  return (
    <div className="ignored-operation">
      <div className="ignored-operation-heading">
        <div>
          <h3>
            Git-ignored folders above{" "}
            {valid ? folderBytes(minimumBytes) : "your threshold"}
          </h3>
          <p>
            A repeatable review of ignored folders. Your threshold is remembered
            on this browser.
            {sourceInventoryAt
              ? ` Saved inventory: ${new Date(sourceInventoryAt).toLocaleString()}.`
              : ""}
          </p>
        </div>
        <div className="routine-actions">
          <button
            className="primary small"
            disabled={busy || !valid}
            onClick={() => void run()}
          >
            <RefreshCw size={15} className={busy ? "spin" : ""} />
            {busy ? "Checking Git rules…" : "Run ignored-folder check"}
          </button>
        </div>
      </div>
      <p className="folder-accounting">
        Ignore status is checked now against saved inventory membership
        {sourceInventoryAt
          ? ` from ${new Date(sourceInventoryAt).toLocaleString()}`
          : ""}
        . Review cleanup checks current contents and rebuild instructions before
        confirmation.
      </p>
      {error && (
        <div className="alert error" role="alert">
          {error}
        </div>
      )}
      {stale && (
        <div className="alert" role="status">
          The threshold changed. Run the operation again to update these
          results.
        </div>
      )}
      {result && (
        <>
          <div className="folder-total-summary" role="status">
            <strong>{targets.length.toLocaleString()} ignored folders</strong>
            <span>{matchedCount.toLocaleString()} recorded matches</span>
            <span>{unverifiedLeadCount.toLocaleString()} unverified leads</span>
            <span>
              {classified.some(
                (entry) => entry.sizeEvidence.kind === "cached",
              )
                ? "≈ "
                : ""}
              {folderBytes(knownTotalBytes)} recorded logical total · no
              overlapping rows
            </span>
            <span>
              Git checked {new Date(result.checkedAt).toLocaleString()}
            </span>
          </div>
          {unverifiedLeadCount > 0 && onRefreshInventory && (
            <div className="alert info" role="status">
              <span>
                {unverifiedLeadCount.toLocaleString()} Git-ignored{" "}
                {unverifiedLeadCount === 1 ? "lead has" : "leads have"} cached,
                lower-bound, or unknown size evidence and cannot confirm the
                threshold. Run Refresh inventory in Fresh mode before cleanup.
              </span>
              <button
                type="button"
                disabled={!canScan}
                onClick={onRefreshInventory}
              >
                Refresh inventory
              </button>
            </div>
          )}
          <details className="ignored-notes">
            <summary>Size and safety notes</summary>
            {result.notices.map((notice) => (
              <p className="folder-accounting" key={notice}>
                {notice}
              </p>
            ))}
          </details>
          {(!result.coverage.complete ||
            result.errors.length > 0 ||
            result.skipped.length > 0) && (
            <details className="alert ignored-coverage">
              <summary>
                Partial Git inspection · {result.coverage.checkedDirectories} of{" "}
                {result.coverage.candidateCount} candidate folders checked
              </summary>
              {[...result.errors, ...result.skipped]
                .slice(0, 20)
                .map((item) => (
                  <p key={item.path}>
                    <code>{item.path}</code> — {item.reason}
                  </p>
                ))}
            </details>
          )}
          <div aria-label="Git-ignored folder results" aria-busy={busy}>
            {classified
              .slice(0, limit)
              .map(({ item, sizeEvidence, unverifiedLead }) => {
                const byteValue = sizeEvidence.logicalBytes;
                const canCleanup =
                  Boolean(onPrepare) && !unverifiedLead && item.cleanupSupported;
                return (
                  <div
                    className="folder-tree-row ignored-folder-row"
                    key={item.path}
                  >
                    <div className="folder-tree-name">
                      <FolderGit2 size={19} />
                      <div className="large-folder-path">
                        <strong>{basename(item.path)}</strong>
                        {unverifiedLead ? (
                          <span className="folder-context unverified-badge">
                            Threshold unverified · Review only
                          </span>
                        ) : (
                          !item.cleanupSupported && (
                            <span className="folder-context">Review only</span>
                          )
                        )}
                        <code>{item.path}</code>
                        <small>
                          Ignored by {item.ignore.source}:{item.ignore.line} ·{" "}
                          <code>{item.ignore.pattern}</code>
                        </small>
                        <small>Repository: {item.repository}</small>
                        <small>{item.reason}</small>
                        <small>
                          {sizeEvidence.kind === "cached"
                            ? "Cached estimate size"
                            : sizeEvidence.kind === "lower-bound"
                              ? "Lower-bound scan size"
                              : sizeEvidence.kind === "unknown"
                                ? "Size unknown"
                                : "Recorded scan size"}
                          {sizeEvidence.measuredAt
                            ? ` · ${new Date(sizeEvidence.measuredAt).toLocaleString()}`
                            : sourceInventoryAt
                              ? ` · Inventory ${new Date(sourceInventoryAt).toLocaleString()}`
                              : ""}
                        </small>
                      </div>
                    </div>
                    <div
                      className="large-folder-bytes"
                      title={
                        typeof byteValue === "number"
                          ? `${byteValue.toLocaleString()} bytes`
                          : "Size unknown"
                      }
                    >
                      <strong>
                        {typeof byteValue !== "number"
                          ? "Size unknown"
                          : `${sizeEvidence.kind === "cached" ? "≈ " : ""}${folderBytes(byteValue)}`}
                      </strong>
                    </div>
                    <div className="folder-row-actions">
                      {canCleanup && (
                        <button
                          className="secondary small"
                          disabled={busy || !!stale || !!error}
                          aria-label={`Review cleanup for ${item.path}`}
                          onClick={() =>
                            onPrepare!({ scanId, directoryPath: item.path })
                          }
                        >
                          Review cleanup
                        </button>
                      )}
                      {unverifiedLead && onRefreshInventory && (
                        <button
                          type="button"
                          className="secondary small"
                          disabled={!canScan}
                          onClick={onRefreshInventory}
                        >
                          Refresh inventory
                        </button>
                      )}
                      <button
                        className="icon-btn"
                        aria-label={`Open folder ${item.path}`}
                        onClick={() => onReveal(item.path)}
                      >
                        <ArrowUpRight size={17} />
                      </button>
                    </div>
                  </div>
                );
              })}
          </div>
          {targets.length > limit && (
            <button
              className="secondary small"
              onClick={() => setLimit(limit + 50)}
            >
              Show more ignored folders
            </button>
          )}
          {!targets.length && (
            <div className="empty">
              <FolderGit2 size={30} />
              <h3>No recorded matches</h3>
              <p>
                {sourceInventoryAt
                  ? `No Git-ignored recorded matches or leads in saved inventory from ${new Date(sourceInventoryAt).toLocaleString()}. `
                  : "No Git-ignored recorded matches or leads in this saved inventory. "}
                Lower the threshold or run Refresh inventory.
              </p>
            </div>
          )}
        </>
      )}
    </div>
  );
}
