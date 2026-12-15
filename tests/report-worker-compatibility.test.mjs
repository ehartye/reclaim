import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createApp } from "../server/app.mjs";

const appModulePath = fileURLToPath(new URL("../server/app.mjs", import.meta.url));

function sha256(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

function makeLargeScanReport(scanId, root, { extraDirs = [] } = {}) {
  const completedAt = "2026-12-15T10:00:00.000Z";
  const directories = [
    {
      path: root,
      bytes: 2_000_000_000,
      fileCount: 20,
      complete: true,
      estimated: false,
      hasGitFile: false,
      directoryCount: 4 + extraDirs.length,
      measuredAt: completedAt,
    },
    ...extraDirs,
  ];
  return {
    id: scanId,
    root,
    name: path.basename(root),
    status: "completed",
    startedAt: "2026-12-15T09:59:00.000Z",
    completedAt,
    durationMs: 1000,
    totalBytes: 2_000_000_000,
    fileCount: 20,
    directoryCount: directories.length,
    options: {
      operation: "folder-sizes",
      folderScanMode: "fresh",
      folderMinBytes: 100,
      exclusions: [],
      skipCloud: true,
    },
    folderSizing: {
      accountingVersion: 2,
      minimumBytes: 100,
      basis: "logical-file-entries",
      scopeComplete: true,
      matchingCount: directories.length,
      estimated: false,
    },
    directories,
    skipped: [],
    errors: [],
    notices: ["Logical totals note"],
  };
}

test("server/app.mjs eliminates loadScan and HTTP thread never parses report directories or >256 KiB payloads across all endpoints", async (t) => {
  const appSource = await readFile(appModulePath, "utf8");
  assert.equal(
    /\bloadScan\b/.test(appSource),
    false,
    "server/app.mjs must not define or call loadScan",
  );

  const temp = await mkdtemp(path.join(tmpdir(), "reclaim-worker-compat-"));
  const root = path.join(temp, "workspace");
  const distDir = path.join(root, "app", "dist");
  const ignoredDir = path.join(root, "app", "build");
  const cacheDir = path.join(temp, "npm-cache", "_cacache");
  const dataDir = path.join(temp, "data");
  for (const dir of [distDir, ignoredDir, cacheDir, dataDir]) {
    await mkdir(dir, { recursive: true });
  }
  await writeFile(
    path.join(root, "app", "package.json"),
    JSON.stringify({ scripts: { build: "vite build" } }),
  );
  await writeFile(path.join(distDir, "bundle.js"), "console.log('ok');");
  await writeFile(path.join(ignoredDir, "out.bin"), "ignored-build");
  await writeFile(path.join(cacheDir, "entry"), "cache-data");
  execFileSync("git", ["-C", root, "init", "-b", "main"], { windowsHide: true });
  await writeFile(path.join(root, ".gitignore"), "app/build/\n");

  const scanId = randomUUID();
  const formulaPath = "=SUM(A1)";
  const paddingDirs = Array.from({ length: 1200 }, (_, i) => ({
    path: path.join(root, `pad-${String(i).padStart(4, "0")}-${"x".repeat(220)}`),
    bytes: 150 + i,
    fileCount: 1,
    complete: true,
    estimated: false,
    hasGitFile: false,
    directoryCount: 1,
    measuredAt: "2026-12-15T10:00:00.000Z",
  }));
  const report = makeLargeScanReport(scanId, root, {
    extraDirs: [
      {
        path: distDir,
        bytes: 600_000_000,
        fileCount: 1,
        complete: true,
        estimated: false,
        hasGitFile: false,
        directoryCount: 1,
        measuredAt: "2026-12-15T10:00:00.000Z",
      },
      {
        path: ignoredDir,
        bytes: 700_000_000,
        fileCount: 1,
        complete: true,
        estimated: false,
        hasGitFile: false,
        directoryCount: 1,
        measuredAt: "2026-12-15T10:00:00.000Z",
      },
      {
        path: formulaPath,
        bytes: 800_000_000,
        fileCount: 2,
        complete: true,
        estimated: false,
        hasGitFile: false,
        directoryCount: 1,
        measuredAt: "2026-12-15T10:00:00.000Z",
      },
      ...paddingDirs,
    ],
  });
  const reportPath = path.join(dataDir, `${scanId}.json`);
  const reportRaw = JSON.stringify(report);
  assert.ok(
    Buffer.byteLength(reportRaw, "utf8") > 256 * 1024,
    "fixture report must exceed 256 KiB to exercise HTTP-thread parse guard",
  );
  const reportSha = sha256(Buffer.from(reportRaw, "utf8"));
  await writeFile(reportPath, reportRaw, "utf8");
  await writeFile(
    path.join(dataDir, "state.json"),
    JSON.stringify({
      settings: { developmentRoots: [root], exclusions: [], skipCloud: true },
      scans: [
        {
          id: scanId,
          operation: "folder-sizes",
          root,
          status: "completed",
          startedAt: report.startedAt,
          completedAt: report.completedAt,
          totalBytes: report.totalBytes,
          fileCount: report.fileCount,
        },
      ],
      cleanups: [],
    }),
  );

  let app = null;
  const originalJsonParse = JSON.parse;
  const parseViolations = [];
  let guardActive = false;

  t.after(async () => {
    guardActive = false;
    JSON.parse = originalJsonParse;
    await app?.close().catch(() => {});
    await rm(temp, { recursive: true, force: true });
  });

  const revealed = [];
  app = await createApp({
    dataDir,
    revealFolder: async (folder) => {
      revealed.push(folder);
    },
    routineProbe: async () => ({
      scopes: [{ routineId: "npm-cache", path: cacheDir }],
      notices: ["Fixture probe."],
    }),
  });
  await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const state = await fetch(`${base}/api/state`).then((r) => r.json());

  const post = (route, body) =>
    fetch(`${base}/api/${route}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Reclaim-Token": state.token,
      },
      body: JSON.stringify(body),
    });

  // Instrument HTTP-process JSON.parse during all server route handling.
  JSON.parse = function guardedParse(text, reviver) {
    if (guardActive && typeof text === "string") {
      if (Buffer.byteLength(text, "utf8") > 256 * 1024) {
        parseViolations.push(`Oversized HTTP JSON.parse (${text.length} chars)`);
      }
      if (text.includes('"directories"')) {
        parseViolations.push('HTTP JSON.parse touched "directories" payload');
      }
    }
    return originalJsonParse.call(this, text, reviver);
  };
  guardActive = true;

  // 1. GET /api/scans/:id
  const rawScanRes = await fetch(`${base}/api/scans/${scanId}`);
  assert.equal(rawScanRes.status, 200);
  const rawScanBody = await rawScanRes.text();
  assert.equal(rawScanBody, reportRaw);

  // 2. GET /api/scans/:id/report.json
  const exportJsonRes = await fetch(`${base}/api/scans/${scanId}/report.json`);
  assert.equal(exportJsonRes.status, 200);
  assert.match(
    exportJsonRes.headers.get("content-disposition") || "",
    /reclaim-report\.json/,
  );
  const exportJsonText = await exportJsonRes.text();
  guardActive = false;
  const exportJson = originalJsonParse(exportJsonText);
  guardActive = true;
  assert.equal(exportJson.scan.id, scanId);
  assert.equal(
    exportJson.sizeBasis,
    "Logical bytes, not measured allocated disk savings",
  );

  // 3. GET /api/scans/:id/report.csv (BOM, 4 columns, descending bytes, formula neutralization)
  const csvRes = await fetch(`${base}/api/scans/${scanId}/report.csv`);
  assert.equal(csvRes.status, 200);
  const csvBytes = Buffer.from(await csvRes.arrayBuffer());
  assert.equal(
    csvBytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])),
    true,
    "CSV response must start with UTF-8 BOM",
  );
  const csvText = csvBytes.toString("utf8");
  assert.equal(csvText.startsWith("\uFEFF"), true);
  const csvLines = csvText.slice(1).split("\r\n");
  assert.equal(
    csvLines[0],
    '"Folder path","Recursive logical bytes","Files","Coverage"',
  );
  assert.equal(
    csvLines[1],
    `"${root.replaceAll('"', '""')}","2000000000","20","Complete for scan rules"`,
  );
  assert.ok(
    csvLines.some((line) =>
      line.startsWith(`"'${formulaPath.replaceAll('"', '""')}"`),
    ),
    "CSV export must neutralize leading '=' formula characters",
  );

  // 4. POST /api/routines/run (project & non-project scopes)
  const projRunRes = await post("routines/run", {
    routineId: "generated-output",
    scanId,
  });
  assert.equal(projRunRes.status, 200);
  const projRun = originalJsonParse(await projRunRes.text());
  assert.equal(projRun.candidates.length, 2);
  assert.deepEqual(
    projRun.candidates.map((c) => c.path).sort(),
    [ignoredDir, distDir].sort(),
  );

  const cacheRunRes = await post("routines/run", {
    routineId: "npm-cache",
    scanId,
  });
  assert.equal(cacheRunRes.status, 200);

  // 5. POST /api/folders/ignored
  const ignoredRes = await post("folders/ignored", {
    scanId,
    minimumBytes: 1000,
  });
  assert.equal(ignoredRes.status, 200);
  const ignoredData = originalJsonParse(await ignoredRes.text());
  assert.equal(ignoredData.targets.length, 1);
  assert.equal(ignoredData.targets[0].path, ignoredDir);
  assert.equal(ignoredData.targets[0].classification, "qualified-match");

  // 6. POST /api/folders/inspect
  const inspectRes = await post("folders/inspect", {
    scanId,
    path: distDir,
  });
  assert.equal(inspectRes.status, 200);
  const inspectData = originalJsonParse(await inspectRes.text());
  assert.equal(inspectData.files.length, 1);

  // 7. POST /api/cleanup/prepare
  const prepareRes = await post("cleanup/prepare", {
    scanId,
    directoryPath: distDir,
  });
  assert.equal(prepareRes.status, 200);

  // 8. POST /api/reveal
  const revealRes = await post("reveal", {
    scanId,
    path: distDir,
  });
  assert.equal(revealRes.status, 200);
  assert.deepEqual(revealed, [distDir]);

  // 9. POST /api/scans/:id/breakdown
  const breakdownRes = await post(`scans/${scanId}/breakdown`, {});
  assert.equal(breakdownRes.status, 200);
  const breakdown = originalJsonParse(await breakdownRes.text());
  assert.equal(breakdown.scanId, scanId);

  guardActive = false;
  assert.deepEqual(
    parseViolations,
    [],
    `HTTP process must not parse full report payloads: ${parseViolations.join("; ")}`,
  );

  // Original report JSON stayed byte-identical.
  assert.equal(sha256(await readFile(reportPath)), reportSha);
});

test("report worker pre-header errors and mid-stream client aborts leave HTTP server healthy", async (t) => {
  const temp = await mkdtemp(path.join(tmpdir(), "reclaim-worker-errors-"));
  const root = path.join(temp, "workspace");
  const dataDir = path.join(temp, "data");
  await mkdir(root, { recursive: true });
  await mkdir(dataDir, { recursive: true });

  const validId = randomUUID();
  const missingId = randomUUID();
  const corruptId = randomUUID();
  const unsupportedId = randomUUID();

  const extraDirs = Array.from({ length: 1500 }, (_, i) => ({
    path: path.join(root, `dir-${i}-${"p".repeat(200)}`),
    bytes: 500 + i,
    fileCount: 1,
    complete: true,
    estimated: false,
    hasGitFile: false,
    directoryCount: 1,
    measuredAt: "2026-12-15T10:00:00.000Z",
  }));
  const validReport = makeLargeScanReport(validId, root, { extraDirs });
  await writeFile(
    path.join(dataDir, `${validId}.json`),
    JSON.stringify(validReport),
  );
  await writeFile(path.join(dataDir, `${corruptId}.json`), "{broken-json");
  await writeFile(
    path.join(dataDir, `${unsupportedId}.json`),
    JSON.stringify({
      id: unsupportedId,
      root,
      totalBytes: 100,
      options: { operation: "duplicates" },
      folderSizing: { accountingVersion: 1 },
      directories: [],
    }),
  );
  await writeFile(
    path.join(dataDir, "state.json"),
    JSON.stringify({
      settings: { developmentRoots: [root], exclusions: [], skipCloud: true },
      scans: [
        { id: validId, root, operation: "folder-sizes" },
        { id: missingId, root, operation: "folder-sizes" },
        { id: corruptId, root, operation: "folder-sizes" },
        { id: unsupportedId, root, operation: "folder-sizes" },
      ],
      cleanups: [],
    }),
  );

  let app = null;
  t.after(async () => {
    await app?.close().catch(() => {});
    await rm(temp, { recursive: true, force: true });
  });

  app = await createApp({ dataDir });
  await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
  const port = app.server.address().port;
  const base = `http://127.0.0.1:${port}`;

  // Pre-header 404, 400 corrupt, 400 unsupported
  assert.equal((await fetch(`${base}/api/scans/${missingId}`)).status, 404);
  assert.equal((await fetch(`${base}/api/scans/${corruptId}`)).status, 400);
  assert.equal((await fetch(`${base}/api/scans/${unsupportedId}`)).status, 400);
  assert.equal(
    (await fetch(`${base}/api/scans/${corruptId}/report.csv`)).status,
    400,
  );

  // Mid-stream client disconnect after headers arrive
  await new Promise((resolve, reject) => {
    const req = http.get(
      { host: "127.0.0.1", port, path: `/api/scans/${validId}` },
      (res) => {
        assert.equal(res.statusCode, 200);
        res.once("data", () => {
          req.destroy();
          resolve();
        });
      },
    );
    req.on("error", (err) => {
      if (err.code !== "ECONNRESET") reject(err);
    });
  });

  // Subsequent valid requests succeed cleanly after both errors and mid-stream abort.
  const followUp = await fetch(`${base}/api/scans/${validId}`);
  assert.equal(followUp.status, 200);
  assert.equal((await followUp.json()).id, validId);
  const followUpCsv = await fetch(`${base}/api/scans/${validId}/report.csv`);
  assert.equal(followUpCsv.status, 200);
  assert.match(await followUpCsv.text(), /Folder path/);
});
