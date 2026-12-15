import { isMainThread, parentPort, workerData } from "node:worker_threads";
import { open, rename, rm, statfs } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { scan } from "./scanner.mjs";
import { loadFolderCache, saveFolderCache } from "./folder-cache.mjs";
import {
  buildSpaceBreakdown,
  writeSpaceBreakdown,
} from "./space-breakdown.mjs";
import { writeInventoryIndexFromScan } from "./inventory-index.mjs";

export async function writeScanReportAtomically(filePath, result) {
  const tempPath = `${filePath}.${randomUUID()}.tmp`;
  const handle = await open(tempPath, "wx", 0o600);
  let written = false;
  let renamed = false;
  try {
    const entries = Object.entries(result).filter(
      ([, value]) => value !== undefined,
    );
    await handle.write("{");
    let firstKey = true;
    for (const [key, value] of entries) {
      const prefix = (firstKey ? "" : ",") + JSON.stringify(key) + ":";
      firstKey = false;
      if (key === "directories" && Array.isArray(value)) {
        await handle.write(prefix + "[");
        let chunk = "";
        for (let i = 0; i < value.length; i++) {
          chunk += (i > 0 ? "," : "") + JSON.stringify(value[i]);
          if (chunk.length >= 65536) {
            await handle.write(chunk);
            chunk = "";
          }
        }
        if (chunk) await handle.write(chunk);
        await handle.write("]");
      } else {
        await handle.write(prefix + JSON.stringify(value));
      }
    }
    await handle.write("}");
    await handle.sync();
    written = true;
  } finally {
    await handle.close();
    if (!written) {
      await rm(tempPath, { force: true }).catch(() => {});
    }
  }
  try {
    await rename(tempPath, filePath);
    renamed = true;
  } finally {
    if (!renamed) {
      await rm(tempPath, { force: true }).catch(() => {});
    }
  }
}

export async function writeScanBreakdown(
  result,
  dataDir,
  {
    volumeLookup,
    buildBreakdown = buildSpaceBreakdown,
    persistBreakdown = writeSpaceBreakdown,
  } = {},
) {
  if (!result?.folderSizing) return null;
  try {
    const breakdown = await buildBreakdown(result, {
      mode: "live",
      volumeLookup,
    });
    return await persistBreakdown(dataDir, breakdown);
  } catch (e) {
    result.notices.push("Space breakdown could not be saved: " + e.message);
    return null;
  }
}

if (!isMainThread && parentPort && workerData) {
  const controller = new AbortController(),
    flag = new Int32Array(workerData.cancellation);
  parentPort.on("message", (message) => {
    if (message === "abort") controller.abort();
  });
  const signal = {
    get aborted() {
      return Atomics.load(flag, 0) === 1;
    },
    addEventListener: (...args) => controller.signal.addEventListener(...args),
    removeEventListener: (...args) =>
      controller.signal.removeEventListener(...args),
  };
  try {
    const folderCache = await loadFolderCache(
      workerData.dataDir,
      workerData.options,
      workerData.cleanupChanges !== undefined
        ? { cleanupChanges: workerData.cleanupChanges }
        : undefined,
    );
    const result = await scan(workerData.options, {
      signal,
      folderCache,
      onProgress: (progress) =>
        parentPort.postMessage({ type: "progress", progress }),
    });
    if (result.folderSizing)
      try {
        await saveFolderCache(
          workerData.dataDir,
          workerData.options,
          folderCache,
          result,
        );
      } catch (e) {
        result.notices.push("Folder cache could not be saved: " + e.message);
      }
    try {
      const disk = await statfs(result.root);
      result.disk = {
        total: disk.blocks * disk.bsize,
        free: disk.bavail * disk.bsize,
      };
    } catch {}
    await writeScanBreakdown(result, workerData.dataDir);
    await writeScanReportAtomically(
      path.join(workerData.dataDir, result.id + ".json"),
      result,
    );
    await writeInventoryIndexFromScan(workerData.dataDir, result);
    const summary = {
      id: result.id,
      operation: "folder-sizes",
      root: result.root,
      name: result.name,
      status: result.status,
      startedAt: result.startedAt,
      completedAt: result.completedAt,
      totalBytes: result.totalBytes,
      fileCount: result.fileCount,
      durationMs: result.durationMs,
      coverageKey: createHash("sha256")
        .update(
          JSON.stringify({
            root: result.root,
            exclusions: [...result.options.exclusions].sort(),
            skipCloud: result.options.skipCloud,
            ...(result.folderSizing ? { operation: "folder-sizes" } : {}),
          }),
        )
        .digest("hex"),
    };
    parentPort.postMessage({ type: "done", summary });
  } catch (e) {
    parentPort.postMessage({ type: "error", error: e.message });
  } finally {
    parentPort.close();
  }
}
