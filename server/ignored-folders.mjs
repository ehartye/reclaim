import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { describeGenerated, git, within } from "./project-discovery.mjs";
import {
  adaptLegacyDirectoryEvidence,
  adaptLegacyReportEvidence,
  classifyThresholdEvidence,
  isValidIsoDate,
} from "../shared/inventory-evidence.ts";

// Ask Git rather than interpreting .gitignore patterns ourselves. NUL fields
// preserve spaces, tabs, newlines and non-ASCII paths and ignore patterns.
function checkIgnores(root, paths) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      "git",
      [
        "--no-optional-locks",
        "-c",
        "core.fsmonitor=false",
        "-C",
        root,
        "check-ignore",
        "--stdin",
        "-z",
        "--verbose",
      ],
      {
        windowsHide: true,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      },
    );
    let output = "",
      stderr = "",
      failed = false;
    const fail = (error) => {
      if (!failed) {
        failed = true;
        child.kill();
        reject(error);
      }
    };
    const timer = setTimeout(
      () => fail(new Error("Git ignore inspection timed out.")),
      15000,
    );
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (data) => {
      output += data;
      if (output.length > 8 * 1024 ** 2)
        fail(
          new Error(
            "Git ignore output is too large. Choose a narrower search area.",
          ),
        );
    });
    child.stderr.on("data", (data) => {
      stderr = (stderr + data).slice(0, 2000);
    });
    child.on("error", fail);
    child.stdin.on("error", fail);
    child.on("close", (code) => {
      clearTimeout(timer);
      if (failed) return;
      if (code !== 0 && code !== 1)
        return reject(
          new Error(stderr.trim() || "Git ignore inspection failed."),
        );
      const fields = output.split("\0");
      const matches = [];
      for (let i = 0; i + 3 < fields.length; i += 4) {
        const [source, line, pattern, relative] = fields.slice(i, i + 4);
        if (pattern && !pattern.startsWith("!"))
          matches.push({ source, line: Number(line), pattern, relative });
      }
      resolve(matches);
    });
    child.stdin.end(paths.map((p) => p + "\0").join(""));
  });
}

export async function findIgnoredFolders(
  input,
  minimumBytes,
  {
    exclusions = [],
    skipCloud = true,
    protectedReason = () => null,
    maxDirectories = 10000,
    budgetMs = 30000,
  } = {},
) {
  const deadline = Date.now() + budgetMs;
  const groups = new Map(),
    owners = new Map(),
    errors = [],
    skipped = [];
  const isIndexed = Boolean(
    input &&
      typeof input === "object" &&
      input.indexMeta &&
      Array.isArray(input.candidates),
  );
  const scanId = isIndexed ? input.indexMeta.scanId : input.id;
  const scanRoot = isIndexed ? input.indexMeta.root : input.root;
  const recordedAt = isIndexed ? input.indexMeta.completedAt : input.completedAt;
  const sourceInventoryAt = isValidIsoDate(recordedAt) ? recordedAt : null;
  const reportEstimated = isIndexed
    ? Boolean(input.indexMeta.folderSizing?.estimated)
    : Boolean(input.folderSizing?.estimated);
  const reportFreshness = isIndexed
    ? input.indexMeta.freshness || null
    : input.freshness || adaptLegacyReportEvidence(input).freshness;

  let candidates;
  let totalCandidateCount;
  let queryTruncated = false;

  if (isIndexed) {
    candidates = input.candidates.slice(0, maxDirectories).map((d) => {
      const sizeEvidence =
        d.sizeEvidence && typeof d.sizeEvidence === "object"
          ? d.sizeEvidence
          : {
              kind: "unknown",
              logicalBytes:
                Number.isSafeInteger(d.bytes) && d.bytes >= 0 ? d.bytes : null,
              measuredAt: isValidIsoDate(d.measuredAt) ? d.measuredAt : null,
            };
      const threshold = classifyThresholdEvidence(sizeEvidence, minimumBytes, {
        sourceInventoryAt,
      });
      const freshness = d.freshness || {
        kind:
          sizeEvidence.kind === "cached"
            ? "cached"
            : sizeEvidence.kind === "unknown"
              ? "unknown"
              : sizeEvidence.measuredAt
                ? "fresh"
                : "unknown",
        measuredAt: sizeEvidence.measuredAt ?? null,
        sourceInventoryAt,
        checkedAt: null,
      };
      return {
        ...d,
        sizeEvidence,
        freshness,
        classification: threshold.classification,
        sourceInventoryAt: threshold.sourceInventoryAt,
      };
    });
    totalCandidateCount = Number.isSafeInteger(input.totalCandidateCount)
      ? input.totalCandidateCount
      : input.candidates.length;
    queryTruncated =
      Boolean(input.truncated) ||
      totalCandidateCount > candidates.length ||
      input.candidates.length > maxDirectories;
  } else {
    const filtered = [];
    for (const d of input.directories || []) {
      if (
        !d ||
        typeof d.path !== "string" ||
        !within(d.path, scanRoot) ||
        d.path
          .split(path.sep)
          .some(
            (part) =>
              part.toLowerCase() === ".git" ||
              (skipCloud && /^OneDrive/i.test(part)),
          ) ||
        exclusions.some((e) =>
          path.isAbsolute(e)
            ? within(d.path, e)
            : d.path
                .split(path.sep)
                .some((part) => part.toLowerCase() === e.toLowerCase()),
        )
      ) {
        continue;
      }
      let sizeEvidence;
      let freshness;
      if (d.sizeEvidence && typeof d.sizeEvidence === "object") {
        sizeEvidence = d.sizeEvidence;
        freshness = d.freshness || {
          kind:
            sizeEvidence.kind === "cached"
              ? "cached"
              : sizeEvidence.kind === "unknown"
                ? "unknown"
                : sizeEvidence.measuredAt
                  ? "fresh"
                  : "unknown",
          measuredAt: sizeEvidence.measuredAt ?? null,
          sourceInventoryAt,
          checkedAt: null,
        };
      } else {
        const adapted = adaptLegacyDirectoryEvidence(d, input);
        sizeEvidence = adapted.sizeEvidence;
        freshness = adapted.freshness;
      }
      const threshold = classifyThresholdEvidence(sizeEvidence, minimumBytes, {
        sourceInventoryAt,
      });
      if (threshold.classification === "no-recorded-match") continue;
      filtered.push({
        ...d,
        sizeEvidence,
        freshness,
        classification: threshold.classification,
        sourceInventoryAt: threshold.sourceInventoryAt,
      });
    }
    filtered.sort(
      (a, b) => (b.bytes ?? -1) - (a.bytes ?? -1) || a.path.localeCompare(b.path),
    );
    totalCandidateCount = filtered.length;
    queryTruncated = filtered.length > maxDirectories;
    candidates = filtered.slice(0, maxDirectories);
  }

  let complete = !queryTruncated,
    checkedDirectories = 0,
    nonRepositoryDirectories = 0,
    gitCheckedDirectories = 0,
    repositoriesChecked = 0;
  async function owner(directory) {
    const visited = [];
    let root = null;
    for (let current = directory; ; current = path.dirname(current)) {
      if (owners.has(current)) {
        root = owners.get(current);
        break;
      }
      visited.push(current);
      try {
        await lstat(path.join(current, ".git"));
        root = current;
        break;
      } catch (e) {
        if (e.code !== "ENOENT" && e.code !== "ENOTDIR") throw e;
      }
      if (current === path.dirname(current)) break;
    }
    for (const visitedPath of visited) owners.set(visitedPath, root);
    return root;
  }
  for (const d of candidates) {
    if (Date.now() > deadline) {
      complete = false;
      break;
    }
    try {
      const info = await lstat(d.path);
      if (
        !info.isDirectory() ||
        info.isSymbolicLink() ||
        path.resolve(await realpath(d.path)).toLowerCase() !==
          path.resolve(d.path).toLowerCase()
      ) {
        skipped.push({
          path: d.path,
          reason: "Linked or unavailable directory.",
        });
        continue;
      }
      const root = await owner(d.path);
      checkedDirectories++;
      if (!root || root === d.path) {
        nonRepositoryDirectories++;
        continue;
      }
      const list = groups.get(root) || [];
      list.push(d);
      groups.set(root, list);
    } catch (e) {
      skipped.push({ path: d.path, reason: e.message });
    }
  }
  if (
    totalCandidateCount > maxDirectories ||
    checkedDirectories + skipped.length <
      Math.min(totalCandidateCount, maxDirectories)
  )
    complete = false;
  const matches = [];
  const repositories = [...groups];
  let nextRepository = 0;
  async function checkRepositories() {
    while (nextRepository < repositories.length) {
      if (Date.now() > deadline) {
        complete = false;
        return;
      }
      const [root, directories] = repositories[nextRepository++];
      try {
        const actualRoot = (
          await git(root, "rev-parse", "--show-toplevel")
        ).trim();
        if (
          path.resolve(actualRoot).toLowerCase() !==
          path.resolve(root).toLowerCase()
        )
          throw new Error(
            "Repository ownership changed. Run the operation again.",
          );
        const ignored = await checkIgnores(
          root,
          directories.map(
            (d) => path.relative(root, d.path).split(path.sep).join("/") + "/",
          ),
        );
        const byPath = new Map(
          directories.map((d) => [path.resolve(d.path), d]),
        );
        gitCheckedDirectories += directories.length;
        repositoriesChecked++;
        for (const rule of ignored) {
          const directory = byPath.get(path.resolve(root, rule.relative));
          if (directory)
            matches.push({
              ...directory,
              repository: root,
              ignore: {
                source: rule.source,
                line: rule.line,
                pattern: rule.pattern,
              },
            });
        }
      } catch (e) {
        errors.push({ path: root, reason: e.message });
        complete = false;
      }
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(4, repositories.length) }, () =>
      checkRepositories(),
    ),
  );
  // One row per outermost match, even across nested repository boundaries.
  const outermost = [];
  for (const match of matches.sort((a, b) => a.path.length - b.path.length)) {
    if (!outermost.some((parent) => within(match.path, parent.path)))
      outermost.push(match);
  }
  const checkedAt = new Date().toISOString();
  const targets = [];
  let nextMatch = 0;
  async function checkCleanupEvidence() {
    while (nextMatch < outermost.length) {
      const match = outermost[nextMatch++];
      const isBelowThresholdLead =
        match.classification === "unverified-lead" &&
        (match.bytes === null ||
          !Number.isSafeInteger(match.bytes) ||
          match.bytes <= minimumBytes);
      let cleanupSupported = false,
        reason =
          protectedReason(match.path) ||
          (isBelowThresholdLead
            ? "Threshold unverified · Review only: recorded size is cached, partial, or unknown; run a fresh folder totals scan before cleanup."
            : "Ignored by Git; review its contents and restoration steps before cleanup.");
      if (!isBelowThresholdLead) {
        try {
          if (Date.now() > deadline) {
            complete = false;
            throw new Error(
              "Inspection budget reached. Run again with a narrower search area or higher threshold.",
            );
          }
          const tracked = await git(
            match.repository,
            "ls-files",
            "-z",
            "--",
            path.relative(match.repository, match.path),
          );
          if (tracked)
            reason = "Contains tracked files. Preserve project content.";
          else if (!protectedReason(match.path)) {
            const description = await describeGenerated(match.path);
            if (description) {
              cleanupSupported = true;
              reason = description.restore;
            }
          }
        } catch (e) {
          reason = "Cleanup evidence is unavailable: " + e.message;
        }
      }
      targets.push({
        ...match,
        freshness: { ...match.freshness, checkedAt },
        cleanupSupported,
        reason,
      });
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(4, outermost.length) }, () =>
      checkCleanupEvidence(),
    ),
  );
  targets.sort(
    (a, b) => (b.bytes ?? -1) - (a.bytes ?? -1) || a.path.localeCompare(b.path),
  );
  const matchedCount = targets.filter(
    (t) => t.classification === "qualified-match",
  ).length;
  const unverifiedLeadCount = targets.filter(
    (t) => t.classification === "unverified-lead",
  ).length;
  return {
    scanId,
    recordedAt,
    checkedAt,
    sourceInventoryAt,
    freshness: reportFreshness
      ? { ...reportFreshness, checkedAt }
      : { kind: "unknown", measuredAt: null, sourceInventoryAt, checkedAt },
    minimumBytes,
    targets,
    coverage: {
      complete: complete && skipped.length === 0,
      candidateCount: totalCandidateCount,
      checkedDirectories: nonRepositoryDirectories + gitCheckedDirectories,
      repositories: groups.size,
      repositoriesChecked,
      directoryLimit: maxDirectories,
      matchedCount,
      unverifiedLeadCount,
    },
    errors,
    skipped,
    notices: [
      "Git ignore rules were checked now; sizes are from the selected scan and may be dated or estimated.",
      "Only outermost matching folders are listed. Ignored files can include local settings, source assets and saved data; ignore status is not deletion permission.",
      "Logical file-entry sizes can count shared hardlinks more than once and do not guarantee physical free-space recovery.",
      ...(reportEstimated
        ? [
            "Quick scan skipped some descendants. Run a fresh folder totals scan for fuller coverage and current sizes.",
          ]
        : []),
      ...(!complete
        ? [
            "Git inspection was limited. Narrow the search area or raise the size threshold and run again.",
          ]
        : []),
    ],
  };
}
