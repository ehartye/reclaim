import { open, mkdir, writeFile, rename, rm } from "node:fs/promises";
import path from "node:path";
import {
  SPACE_BREAKDOWN_MAX_BYTES,
  SPACE_BREAKDOWN_TOP_LIMIT,
  pathKey,
  isPathWithin,
  selectTopNonOverlappingDirectories,
  fitSpaceBreakdown,
  serializeSpaceBreakdown,
} from "../shared/space-breakdown.ts";
import { lookupVolume } from "./volume.mjs";

export {
  SPACE_BREAKDOWN_MAX_BYTES,
  SPACE_BREAKDOWN_TOP_LIMIT,
  pathKey,
  isPathWithin,
  selectTopNonOverlappingDirectories,
  fitSpaceBreakdown,
  serializeSpaceBreakdown,
};

export function isValidScanId(scanId) {
  return typeof scanId === "string" && /^[a-f\d-]+$/i.test(scanId);
}

export function isSupportedFolderScanReport(report) {
  return Boolean(
    report &&
      typeof report === "object" &&
      !Array.isArray(report) &&
      report.folderSizing?.accountingVersion === 2 &&
      report.options?.operation === "folder-sizes" &&
      typeof report.id === "string" &&
      report.id.length > 0 &&
      typeof report.root === "string" &&
      report.root.length > 0 &&
      Number.isSafeInteger(report.totalBytes) &&
      report.totalBytes >= 0 &&
      Array.isArray(report.directories),
  );
}

export function volumeFromSavedScanDisk(scan, driveRoot) {
  const disk = scan?.disk;
  if (
    disk &&
    typeof disk === "object" &&
    !Array.isArray(disk) &&
    Number.isSafeInteger(disk.total) &&
    disk.total >= 0 &&
    Number.isSafeInteger(disk.free) &&
    disk.free >= 0 &&
    disk.free <= disk.total
  ) {
    return {
      available: true,
      driveRoot,
      source: "saved-scan-disk",
      measuredAt:
        typeof scan.completedAt === "string" && scan.completedAt
          ? scan.completedAt
          : typeof scan.startedAt === "string" && scan.startedAt
            ? scan.startedAt
            : new Date().toISOString(),
      totalBytes: disk.total,
      freeBytes: disk.free,
      usedBytes: disk.total - disk.free,
    };
  }
  return {
    available: false,
    driveRoot,
    reason:
      "Saved scan has no volume usage snapshot; live Get-Volume is not substituted for historical scans.",
  };
}

function buildGap({ scopeKind, status, estimated, totalBytes, volume }) {
  if (scopeKind !== "drive-root") {
    return {
      available: false,
      label: "Unaccounted / System / Access-denied",
      reason:
        "Scan root is a subfolder; drive-wide Get-Volume used bytes include folders outside this scan.",
    };
  }
  if (!volume.available) {
    return {
      available: false,
      label: "Unaccounted / System / Access-denied",
      reason: volume.reason,
    };
  }
  const signedDifferenceBytes = volume.usedBytes - totalBytes;
  const logicalExceedsVolumeUsed = totalBytes > volume.usedBytes;
  const unaccountedBytes = Math.max(0, signedDifferenceBytes);
  let reason;
  if (logicalExceedsVolumeUsed) {
    reason =
      "Counted logical file sizes exceed volume used bytes (for example due to hardlinks or sparse files); physical unaccounted gap cannot be derived from logical totals.";
  } else if (status !== "completed" || estimated) {
    reason = `Scan status is ${status}${estimated ? " with cached branch estimates" : ""}, so unvisited folders are also included in this gap. Remainder reflects protected Windows folders, access-denied paths, links/cloud placeholders, and logical-vs-allocated differences.`;
  } else {
    reason =
      "Difference between volume used bytes and counted logical bytes; reflects protected Windows folders, access-denied paths, links/cloud placeholders, and logical-vs-allocated differences.";
  }
  return {
    available: true,
    label: "Unaccounted / System / Access-denied",
    unaccountedBytes,
    signedDifferenceBytes,
    logicalExceedsVolumeUsed,
    reason,
  };
}

export async function buildSpaceBreakdown(scan, options = {}) {
  if (!isSupportedFolderScanReport(scan)) {
    throw new Error("Unsupported scan report format for space breakdown.");
  }
  const generatedAt = options.generatedAt || new Date().toISOString();
  const startedAt =
    typeof scan.startedAt === "string" && scan.startedAt
      ? scan.startedAt
      : generatedAt;
  const completedAt =
    typeof scan.completedAt === "string" && scan.completedAt
      ? scan.completedAt
      : startedAt;
  const status =
    typeof scan.status === "string" && scan.status ? scan.status : "unknown";
  const resolvedRoot = path.resolve(scan.root);
  const driveRoot = path.parse(resolvedRoot).root || resolvedRoot;
  const scopeKind =
    pathKey(resolvedRoot) === pathKey(driveRoot) ? "drive-root" : "subfolder";
  const estimated = Boolean(scan.folderSizing?.estimated);
  const scopeComplete =
    Boolean(scan.folderSizing?.scopeComplete) &&
    status === "completed" &&
    !estimated;

  const topDirectories =
    options.preselectedTopDirectories ||
    selectTopNonOverlappingDirectories(scan.directories, scan.root, {
      fallbackMeasuredAt: completedAt,
    });
  const topSumBytes = topDirectories.reduce((sum, d) => sum + d.bytes, 0);

  const notices = Array.isArray(scan.notices)
    ? scan.notices.filter((n) => typeof n === "string" && n.trim().length > 0)
    : [];

  let otherCountedBytes = null;
  if (topSumBytes <= scan.totalBytes) {
    otherCountedBytes = scan.totalBytes - topSumBytes;
  } else {
    notices.push(
      "Selected top directories exceed scan total bytes; remaining counted space omitted.",
    );
  }

  let volume;
  if (options.volume) {
    volume = options.volume;
  } else if (
    options.mode === "live" ||
    typeof options.volumeLookup === "function"
  ) {
    if (
      scopeKind === "drive-root" ||
      typeof options.volumeLookup === "function"
    ) {
      volume = await lookupVolume(driveRoot, {
        volumeLookup: options.volumeLookup,
      });
      if (volume.available && volume.source === "get-volume") {
        volume = {
          ...volume,
          measuredAt: completedAt,
        };
      }
    } else {
      volume = {
        available: false,
        driveRoot,
        reason:
          "Scan root is a subfolder; drive-wide Get-Volume used bytes include folders outside this scan.",
      };
    }
  } else {
    volume = volumeFromSavedScanDisk(scan, driveRoot);
  }

  const gap = buildGap({
    scopeKind,
    status,
    estimated,
    totalBytes: scan.totalBytes,
    volume,
  });

  const breakdown = {
    version: 1,
    scanId: scan.id,
    root: scan.root,
    status,
    startedAt,
    completedAt,
    generatedAt,
    scopeKind,
    sizeBasis: "logical-file-entries",
    scopeComplete,
    estimated,
    totalBytes: scan.totalBytes,
    fileCount:
      Number.isSafeInteger(scan.fileCount) && scan.fileCount >= 0
        ? scan.fileCount
        : 0,
    directoryCount:
      Number.isSafeInteger(scan.directoryCount) && scan.directoryCount >= 0
        ? scan.directoryCount
        : 0,
    topDirectories,
    topSumBytes,
    otherCountedBytes,
    volume,
    gap,
    notices,
  };

  return fitSpaceBreakdown(breakdown).breakdown;
}

export function breakdownFilePath(dataDir, scanId) {
  return path.join(dataDir, `${scanId}.breakdown.json`);
}

export async function writeSpaceBreakdown(dataDir, breakdown) {
  if (!isValidScanId(breakdown?.scanId)) {
    throw new Error("Invalid scanId for space breakdown.");
  }
  const { breakdown: fitted, json } = fitSpaceBreakdown(breakdown);
  await mkdir(dataDir, { recursive: true });
  const finalPath = breakdownFilePath(dataDir, fitted.scanId);
  const tmpPath = path.join(dataDir, `${fitted.scanId}.breakdown.tmp`);
  let renamed = false;
  try {
    await writeFile(tmpPath, json, "utf8");
    await rename(tmpPath, finalPath);
    renamed = true;
  } finally {
    if (!renamed) {
      await rm(tmpPath, { force: true }).catch(() => {});
    }
  }
  return fitted;
}

function isValidBreakdownObject(parsed, scanId) {
  return Boolean(
    parsed &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      parsed.version === 1 &&
      parsed.scanId === scanId &&
      typeof parsed.root === "string" &&
      parsed.root.length > 0 &&
      parsed.sizeBasis === "logical-file-entries" &&
      (parsed.scopeKind === "drive-root" || parsed.scopeKind === "subfolder") &&
      Number.isSafeInteger(parsed.totalBytes) &&
      parsed.totalBytes >= 0 &&
      Array.isArray(parsed.topDirectories) &&
      parsed.volume &&
      typeof parsed.volume === "object" &&
      typeof parsed.volume.available === "boolean" &&
      parsed.gap &&
      typeof parsed.gap === "object" &&
      typeof parsed.gap.available === "boolean",
  );
}

export async function readSpaceBreakdown(dataDir, scanId) {
  if (!isValidScanId(scanId)) {
    return {
      ok: false,
      reason: "not-found",
      message: "Space breakdown has not been generated for this scan yet.",
    };
  }
  const filePath = breakdownFilePath(dataDir, scanId);
  let handle;
  try {
    handle = await open(filePath, "r");
  } catch (error) {
    if (error?.code === "ENOENT") {
      return {
        ok: false,
        reason: "not-found",
        message: "Space breakdown has not been generated for this scan yet.",
      };
    }
    return {
      ok: false,
      reason: "unreadable",
      message:
        "Saved space breakdown is unreadable or unsupported. Generate it again.",
    };
  }

  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size >= SPACE_BREAKDOWN_MAX_BYTES) {
      return {
        ok: false,
        reason: "unreadable",
        message:
          "Saved space breakdown is unreadable or unsupported. Generate it again.",
      };
    }
    const buffer = Buffer.alloc(SPACE_BREAKDOWN_MAX_BYTES);
    let totalRead = 0;
    while (totalRead < buffer.length) {
      const { bytesRead } = await handle.read(
        buffer,
        totalRead,
        buffer.length - totalRead,
        null,
      );
      if (!bytesRead) break;
      totalRead += bytesRead;
    }
    if (totalRead >= SPACE_BREAKDOWN_MAX_BYTES) {
      return {
        ok: false,
        reason: "unreadable",
        message:
          "Saved space breakdown is unreadable or unsupported. Generate it again.",
      };
    }
    const parsed = JSON.parse(buffer.toString("utf8", 0, totalRead));
    if (!isValidBreakdownObject(parsed, scanId)) {
      return {
        ok: false,
        reason: "unreadable",
        message:
          "Saved space breakdown is unreadable or unsupported. Generate it again.",
      };
    }
    return { ok: true, breakdown: parsed };
  } catch {
    return {
      ok: false,
      reason: "unreadable",
      message:
        "Saved space breakdown is unreadable or unsupported. Generate it again.",
    };
  } finally {
    await handle.close();
  }
}
