import { chromium, expect } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { mkdtemp, mkdir, open, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createApp } from "../server/app.mjs";

const temp = await mkdtemp(path.join(tmpdir(), "reclaim-landing-ui-"));
const root = path.join(temp, "workspace");
const appDir = path.join(root, "app");
const distDir = path.join(appDir, "dist");
const otherDir = path.join(root, "other");
const dataDir = path.join(temp, "data");

async function sized(filePath, size) {
  await mkdir(path.dirname(filePath), { recursive: true });
  const handle = await open(filePath, "w");
  try {
    await handle.truncate(size);
  } finally {
    await handle.close();
  }
}

await mkdir(distDir, { recursive: true });
await mkdir(otherDir, { recursive: true });
await mkdir(dataDir, { recursive: true });
await mkdir("review", { recursive: true });

await writeFile(
  path.join(appDir, "package.json"),
  JSON.stringify({ scripts: { build: "vite build" } }),
);
await sized(path.join(distDir, "bundle.bin"), 600_000_000);
await sized(path.join(otherDir, "archive.bin"), 300_000_000);
await sized(path.join(root, "root.bin"), 100_000_000);

// Phase 1: Empty workspace check (no sample data, 0 full-report requests, 0 POSTs).
{
  const emptyDataDir = path.join(temp, "empty-data");
  const app = await createApp({
    dataDir: emptyDataDir,
    revealFolder: async () => {
      throw new Error("Tests must not open desktop folders.");
    },
  });
  await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({
    viewport: { width: 1440, height: 1050 },
    reducedMotion: "reduce",
  });
  const page = await context.newPage();
  const errors = [];
  const posts = [];
  const fullReportRequests = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("request", (r) => {
    if (r.method() === "POST") posts.push(r.url());
    const pathname = new URL(r.url()).pathname;
    if (/^\/api\/scans\/[^/]+$/.test(pathname)) {
      fullReportRequests.push(pathname);
    }
  });
  try {
    await page.goto(`http://127.0.0.1:${app.server.address().port}`);
    await expect(
      page.getByRole("heading", { name: "Summary", exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole("heading", { name: "Drive Breakdown", exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole("heading", {
        name: "Last Checked Candidates",
        exact: true,
      }),
    ).toBeVisible();
    await expect(
      page.getByRole("heading", { name: "No folder scans yet", exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole("heading", {
        name: "No routine checks recorded yet",
        exact: true,
      }),
    ).toBeVisible();
    await expect(page.locator("body")).not.toContainText("Sample data");
    expect(fullReportRequests).toEqual([]);
    expect(posts).toEqual([]);

    for (const viewport of [
      { width: 1440, height: 1050 },
      { width: 390, height: 844 },
    ]) {
      await page.setViewportSize(viewport);
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth > innerWidth,
        ),
      ).toBe(false);
      const { violations } = await new AxeBuilder({ page }).analyze();
      expect(
        violations.filter((v) => ["serious", "critical"].includes(v.impact)),
      ).toEqual([]);
    }
    expect(errors).toEqual([]);
  } finally {
    await browser.close();
    await app.close();
  }
}

// Phase 2: Saved scans without/corrupt breakdown, invalid preset, persisted summary, re-check, cleanup & invalidation.
const newestScanId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const olderScanId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const tNew = "2026-12-15T10:00:00.000Z";
const tOld = "2026-12-10T10:00:00.000Z";

const newestReport = {
  id: newestScanId,
  root,
  name: "workspace",
  operation: "folder-sizes",
  status: "completed",
  startedAt: tNew,
  completedAt: tNew,
  durationMs: 25,
  totalBytes: 1_000_000_000,
  fileCount: 3,
  directoryCount: 4,
  skipped: [],
  errors: [],
  notices: [],
  options: { operation: "folder-sizes", exclusions: [], skipCloud: true },
  folderSizing: {
    accountingVersion: 2,
    minimumBytes: 500_000_000,
    basis: "logical-file-entries",
    scopeComplete: true,
    matchingCount: 2,
  },
  directories: [
    { path: root, bytes: 1_000_000_000, fileCount: 3, complete: true },
    { path: appDir, bytes: 600_000_000, fileCount: 1, complete: true },
    { path: distDir, bytes: 600_000_000, fileCount: 1, complete: true },
    { path: otherDir, bytes: 300_000_000, fileCount: 1, complete: true },
  ],
};

const olderReport = {
  ...newestReport,
  id: olderScanId,
  name: "workspace (older)",
  startedAt: tOld,
  completedAt: tOld,
  totalBytes: 900_000_000,
  directories: [
    { path: root, bytes: 900_000_000, fileCount: 2, complete: true },
    { path: appDir, bytes: 600_000_000, fileCount: 1, complete: true },
    { path: distDir, bytes: 600_000_000, fileCount: 1, complete: true },
    { path: otherDir, bytes: 300_000_000, fileCount: 1, complete: true },
  ],
};

await writeFile(
  path.join(dataDir, `${newestScanId}.json`),
  JSON.stringify(newestReport),
);
await writeFile(
  path.join(dataDir, `${olderScanId}.json`),
  JSON.stringify(olderReport),
);
// Corrupt sidecar on the older scan to test BREAKDOWN_UNREADABLE recovery.
await writeFile(path.join(dataDir, `${olderScanId}.breakdown.json`), "{not-json");

const persistedGeneratedSummary = {
  schemaVersion: 1,
  routineId: "generated-output",
  policyVersion: 2,
  scanId: newestScanId,
  checkedAt: tNew,
  status: "successful",
  parameters: {
    routineId: "generated-output",
    policyVersion: 2,
    minimumBytes: 500_000_000,
    minimumAgeDays: null,
    roots: [root],
  },
  summary: {
    candidateCount: 1,
    scopeCount: 1,
    knownBytes: 600_000_000,
    unknownSizeCount: 0,
    estimated: false,
    incomplete: false,
    coverage: {
      complete: true,
      candidateCount: 1,
      checkedDirectories: 1,
      errorCount: 0,
    },
    checkedAt: tNew,
    recordedAt: [tNew],
  },
  candidates: [
    {
      path: distDir,
      mode: "in-app",
      kind: "generated",
      cleanupSupported: true,
      label: "JavaScript build output",
      reason: "Generated output can be rebuilt.",
      restore: "npm run build",
      logicalBytes: 600_000_000,
      estimated: false,
      complete: true,
      recordedAt: tNew,
    },
  ],
  truncatedCandidateCount: 0,
  notices: [],
  invalidated: false,
  persisted: true,
  expired: true,
  preparationDeadline: null,
};

const persistedEngineSummary = {
  schemaVersion: 1,
  routineId: "engine-imports",
  policyVersion: 2,
  scanId: newestScanId,
  checkedAt: tOld,
  status: "successful",
  parameters: {
    routineId: "engine-imports",
    policyVersion: 2,
    minimumBytes: 500_000_000,
    minimumAgeDays: null,
    roots: [root],
  },
  summary: {
    candidateCount: 0,
    scopeCount: 0,
    knownBytes: null,
    unknownSizeCount: 0,
    estimated: false,
    incomplete: false,
    coverage: {
      complete: true,
      candidateCount: 0,
      checkedDirectories: 0,
      errorCount: 0,
    },
    checkedAt: tOld,
    recordedAt: [],
  },
  candidates: [],
  truncatedCandidateCount: 0,
  notices: [],
  invalidated: false,
  persisted: true,
  expired: true,
  preparationDeadline: null,
};

await writeFile(
  path.join(dataDir, "state.json"),
  JSON.stringify({
    settings: { developmentRoots: [root], exclusions: [], skipCloud: true },
    scans: [
      { ...newestReport, directories: undefined },
      { ...olderReport, directories: undefined },
    ],
    cleanups: [],
    routines: {
      schemaVersion: 1,
      presets: {
        "generated-output": {
          routineId: "generated-output",
          policyVersion: 2,
          minimumBytes: 500_000_000,
          minimumAgeDays: null,
          roots: [root],
        },
        "engine-imports": {
          routineId: "engine-imports",
          policyVersion: 2,
          minimumBytes: -5,
          minimumAgeDays: null,
          roots: [root],
        },
      },
    },
    routineSummaries: {
      "generated-output": persistedGeneratedSummary,
      "engine-imports": persistedEngineSummary,
    },
  }),
);

const app = await createApp({
  dataDir,
  revealFolder: async () => {
    throw new Error("Tests must not open desktop folders.");
  },
});
await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
const origin = `http://127.0.0.1:${app.server.address().port}`;
const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({
  viewport: { width: 1440, height: 1050 },
  reducedMotion: "reduce",
});
const page = await context.newPage();
page.setDefaultTimeout(5000);
const errors = [];
const posts = [];
const fullReportRequests = [];
page.on("pageerror", (e) => errors.push(e.message));
page.on("request", (r) => {
  const pathname = new URL(r.url()).pathname;
  if (r.method() === "POST") posts.push(pathname);
  if (r.method() === "GET" && /^\/api\/scans\/[^/]+$/.test(pathname)) {
    fullReportRequests.push(pathname);
  }
});

try {
  await page.clock.install({ time: new Date() });
  await page.goto(origin);

  // 1. Direct Landing View loads without fetching full report or mutating via POST.
  await expect(
    page.getByRole("heading", { name: "Drive Breakdown", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText("Space breakdown has not been generated for this saved scan."),
  ).toBeVisible();
  expect(fullReportRequests).toEqual([]);
  expect(posts).toEqual([]);

  // 2. Unreadable breakdown state when selecting the corrupt older scan.
  await page.getByLabel("Folder scan", { exact: true }).selectOption(olderScanId);
  await expect(
    page.getByText(/unreadable or unsupported/i),
  ).toBeVisible();
  expect(fullReportRequests).toEqual([]);

  // 3. Switch back to newest scan and generate breakdown via POST /api/scans/:id/breakdown.
  await page
    .getByLabel("Folder scan", { exact: true })
    .selectOption(newestScanId);
  await page
    .getByRole("button", {
      name: "Generate breakdown from saved scan",
      exact: true,
    })
    .click();
  await expect(
    page.getByText("Top non-overlapping directories", { exact: true }),
  ).toBeVisible();
  expect(posts).toEqual([`/api/scans/${newestScanId}/breakdown`]);
  expect(fullReportRequests).toEqual([]);
  await expect(page.locator(".landing-dir-row")).toHaveCount(3);
  await expect(page.locator(".landing-dir-list")).toContainText("app");
  await expect(page.locator(".landing-dir-list")).toContainText("other");
  await expect(page.locator(".landing-dir-list")).toContainText(
    "Other counted folders & root files",
  );
  await expect(page.locator(".landing-gap-box")).toContainText(
    "Unaccounted / System / Access-denied",
  );
  await expect(page.locator(".landing-body").first()).toContainText(
    "Non-overlapping directories are never double-counted.",
  );

  // 3b. Stale-closure race: switching scans while POST /api/scans/:id/breakdown is in flight discards the late response.
  let releaseBreakdown;
  let breakdownIntercepted = false;
  const breakdownGate = new Promise((resolve) => {
    releaseBreakdown = resolve;
  });
  await page.route(`**/api/scans/${olderScanId}/breakdown`, async (route) => {
    if (route.request().method() === "POST") {
      breakdownIntercepted = true;
      await breakdownGate;
      await route.fulfill({
        json: {
          ...newestReport,
          version: 1,
          scanId: olderScanId,
          root: "C:\\stale-older-root",
          generatedAt: tOld,
          scopeKind: "subfolder",
          sizeBasis: "logical-file-entries",
          scopeComplete: true,
          estimated: false,
          topDirectories: [],
          topSumBytes: 0,
          otherCountedBytes: 0,
          volume: { available: false, reason: "Stale test response" },
          gap: {
            available: false,
            label: "Unaccounted / System / Access-denied",
            reason: "Stale test response",
          },
        },
      });
      return;
    }
    await route.continue();
  });
  await page.getByLabel("Folder scan", { exact: true }).selectOption(olderScanId);
  await page
    .getByRole("button", {
      name: "Generate breakdown from saved scan",
      exact: true,
    })
    .click();
  await expect.poll(() => breakdownIntercepted).toBe(true);
  await page
    .getByLabel("Folder scan", { exact: true })
    .selectOption(newestScanId);
  await expect(
    page.getByText("Top non-overlapping directories", { exact: true }),
  ).toBeVisible();
  const staleBreakdownResponse = page.waitForResponse(
    (r) =>
      r.url().includes(`/api/scans/${olderScanId}/breakdown`) &&
      r.request().method() === "POST",
  );
  releaseBreakdown();
  await staleBreakdownResponse;
  await expect(page.locator(".landing-meta-row code")).toHaveText(root);
  await expect(page.locator(".landing-panel").first()).not.toContainText(
    "stale-older-root",
  );
  await page.unroute(`**/api/scans/${olderScanId}/breakdown`);

  // 4. Invalid preset disables Re-check and offers Fix settings -> Routines.
  const engineCard = page.locator("[data-landing-routine='engine-imports']");
  await expect(engineCard).toBeVisible();
  await expect(
    engineCard.getByRole("button", { name: "Re-check", exact: true }),
  ).toBeDisabled();
  await expect(
    engineCard.getByRole("button", { name: "Fix settings", exact: true }),
  ).toBeVisible();
  await engineCard
    .getByRole("button", { name: "Fix settings", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "Routines", exact: true }),
  ).toBeVisible();
  await expect(page.locator("#routine-detail")).toContainText(
    "Unity and Godot generated imports",
  );
  expect(fullReportRequests).toEqual([]);

  // Return to Summary via brand or nav.
  await page.getByRole("button", { name: "Summary", exact: true }).click();

  // 5. Persisted candidates are read-only with zero enabled cleanup buttons.
  const genCard = page.locator("[data-landing-routine='generated-output']");
  await expect(genCard).toContainText(
    "Saved summary is read-only. Re-check before reviewing cleanup.",
  );
  await page.clock.setSystemTime(new Date());
  await expect(
    genCard.getByRole("button", { name: "Review cleanup", exact: true }),
  ).toHaveCount(0);

  // 6. Desktop & Mobile layout / Axe checks on ready Landing View.
  for (const viewport of [
    { width: 1440, height: 1050 },
    { width: 390, height: 844 },
  ]) {
    await page.setViewportSize(viewport);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth > innerWidth,
      ),
    ).toBe(false);
    const { violations } = await new AxeBuilder({ page }).analyze();
    expect(
      violations.filter((v) => ["serious", "critical"].includes(v.impact)),
    ).toEqual([]);
    await page.screenshot({
      path: `review/landing-${viewport.width}.png`,
      fullPage: true,
    });
  }
  await page.setViewportSize({ width: 1440, height: 1050 });

  // 7. Re-check runs POST /api/routines/run, enables Review cleanup, and expires after 5 minutes.
  await genCard
    .getByRole("button", { name: "Re-check", exact: true })
    .click();
  await expect(
    genCard.getByRole("button", { name: "Review cleanup", exact: true }),
  ).toBeEnabled();
  await expect(genCard).toContainText("Fresh server check active.");

  // Fast-forward 6 minutes -> 5-minute preparationDeadline expires automatically.
  await page.clock.fastForward(6 * 60 * 1000);
  await expect(
    genCard.getByRole("button", { name: "Review cleanup", exact: true }),
  ).toHaveCount(0);
  await expect(genCard).toContainText(
    "Saved summary is read-only. Re-check before reviewing cleanup.",
  );
  await page.clock.setSystemTime(new Date());

  // 7b. Stale-closure race: switching scans while POST /api/routines/run is in flight discards the late run.
  let releaseRecheck;
  let recheckIntercepted = false;
  const recheckGate = new Promise((resolve) => {
    releaseRecheck = resolve;
  });
  await page.route("**/api/routines/run", async (route) => {
    recheckIntercepted = true;
    await recheckGate;
    const response = await route.fetch();
    await route.fulfill({ response });
  });
  await genCard
    .getByRole("button", { name: "Re-check", exact: true })
    .click();
  await expect.poll(() => recheckIntercepted).toBe(true);
  await page.getByLabel("Folder scan", { exact: true }).selectOption(olderScanId);
  await expect(
    genCard.getByRole("button", { name: "Re-check", exact: true }),
  ).toBeEnabled();
  const staleRecheckResponse = page.waitForResponse(
    (r) => r.url().includes("/api/routines/run") && r.request().method() === "POST",
  );
  releaseRecheck();
  await staleRecheckResponse;
  await expect(
    genCard.getByRole("button", { name: "Review cleanup", exact: true }),
  ).toHaveCount(0);
  await expect(genCard).toContainText(
    "Saved summary is read-only. Re-check before reviewing cleanup.",
  );
  await page.unroute("**/api/routines/run");
  await page
    .getByLabel("Folder scan", { exact: true })
    .selectOption(newestScanId);

  // 7c. Unverified threshold leads (cached / lower-bound) must show "Threshold unverified · Review only" and never render "Review cleanup".
  await page.route("**/api/routines/run", async (route) => {
    const body = route.request().postDataJSON();
    await route.fulfill({
      json: {
        id: "unverified-recheck-run",
        routineId: body.routineId,
        policyVersion: 2,
        parameters: {
          routineId: body.routineId,
          policyVersion: 2,
          minimumBytes: 500_000_000,
          minimumAgeDays: null,
          roots: [root],
        },
        scanId: newestScanId,
        checkedAt: await page.evaluate(() => new Date().toISOString()),
        candidates: [
          {
            id: "cached-unverified",
            path: distDir,
            mode: "in-app",
            kind: "generated",
            cleanupSupported: true,
            label: "JavaScript build output",
            reason: "Generated output can be rebuilt.",
            logicalBytes: 600_000_000,
            estimated: true,
            complete: true,
            recordedAt: tNew,
            classification: "unverified-lead",
            sizeEvidence: {
              kind: "cached",
              logicalBytes: 600_000_000,
              measuredAt: tNew,
            },
          },
          {
            id: "lower-bound-unverified",
            path: path.join(root, "partial-build"),
            mode: "in-app",
            kind: "generated",
            cleanupSupported: true,
            label: "Partial build output",
            reason: "Generated output can be rebuilt.",
            logicalBytes: 600_000_000,
            estimated: false,
            complete: false,
            recordedAt: tNew,
            sizeEvidence: {
              kind: "lower-bound",
              logicalBytes: 600_000_000,
              measuredAt: tNew,
            },
          },
        ],
        coverage: {
          complete: false,
          candidateCount: 2,
          checkedDirectories: 2,
          errors: [],
        },
        notices: [],
      },
    });
  });
  await genCard
    .getByRole("button", { name: "Re-check", exact: true })
    .click();
  await expect(genCard).toContainText("Threshold unverified · Review only");
  await expect(
    genCard.getByRole("button", { name: "Review cleanup", exact: true }),
  ).toHaveCount(0);
  await page.unroute("**/api/routines/run");

  // Re-check again, verify scan switch clears liveRuns, then re-check and delete via CleanupDialog.
  await genCard
    .getByRole("button", { name: "Re-check", exact: true })
    .click();
  await expect(
    genCard.getByRole("button", { name: "Review cleanup", exact: true }),
  ).toBeEnabled();
  await page.getByLabel("Folder scan", { exact: true }).selectOption(olderScanId);
  await expect(
    genCard.getByRole("button", { name: "Review cleanup", exact: true }),
  ).toHaveCount(0);
  await page
    .getByLabel("Folder scan", { exact: true })
    .selectOption(newestScanId);
  await genCard
    .getByRole("button", { name: "Re-check", exact: true })
    .click();
  await genCard
    .getByRole("button", { name: "Review cleanup", exact: true })
    .click();

  const dialog = page.getByRole("dialog", {
    name: "Confirm permanent deletion",
  });
  await expect(dialog).toBeVisible();
  await expect(
    dialog.getByRole("button", { name: "Delete permanently", exact: true }),
  ).toBeDisabled();
  await dialog.locator("#delete-phrase").fill("DELETE wrong");
  await expect(
    dialog.getByRole("button", { name: "Delete permanently", exact: true }),
  ).toBeDisabled();
  await dialog.locator("#delete-phrase").fill("DELETE dist");
  await expect(
    dialog.getByRole("button", { name: "Delete permanently", exact: true }),
  ).toBeEnabled();
  await dialog
    .getByRole("button", { name: "Delete permanently", exact: true })
    .click();
  await expect(dialog).toContainText("Deleted permanently");
  await dialog.getByRole("button", { name: "Close", exact: true }).click();

  await expect(stat(distDir)).rejects.toMatchObject({ code: "ENOENT" });

  // liveRuns cleared and overlapping summary automatically invalidated.
  await expect(
    genCard.getByRole("button", { name: "Review cleanup", exact: true }),
  ).toHaveCount(0);
  await expect(genCard).toContainText("Invalidated after cleanup of");
  await expect(page.locator(".landing-panel").first()).toContainText(
    "Cleanup changed this area after the scan.",
  );
  expect(fullReportRequests).toEqual([]);

  // 8. Explore in Folders finally loads the full report.
  await page
    .getByRole("button", { name: "Explore in Folders", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "Folders", exact: true }),
  ).toBeVisible();
  await expect(page.locator(".folder-tree-row")).toHaveCount(1);
  expect(fullReportRequests).toEqual([`/api/scans/${newestScanId}`]);
  expect(errors).toEqual([]);
  console.log(
    "Landing browser passed: zero full-report/POST on load, empty state, missing/unreadable breakdown & worker generation, invalid preset guard, read-only persisted summaries, 5-min expiry, scan-switch clear, typed cleanup & auto-invalidation, Explore in Folders, desktop/mobile overflow and Axe.",
  );
} finally {
  await browser.close();
  await app.close();
  await rm(temp, { recursive: true, force: true });
}
