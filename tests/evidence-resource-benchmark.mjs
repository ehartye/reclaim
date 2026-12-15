import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { execFile, execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { promisify } from "node:util";
import { createApp } from "../server/app.mjs";
import {
  clearReadCache,
  getReadCacheStats,
} from "../server/inventory-index.mjs";
import {
  createProofStore,
  defaultRoutineScopes,
} from "../server/routine-discovery.mjs";

const execFileAsync = promisify(execFile);

const SEED = "reclaim-wp6-resource-benchmark-v1";
const MIN_FIXTURE_BYTES = 256 * 1024 * 1024;
const DIRECTORY_ROW_COUNT = 200_000;
const WORKER_WORKING_SET_LIMIT_BYTES = 256 * 1024 * 1024;
const PROOF_BUDGET_LIMIT_BYTES = 8 * 1024 * 1024;
const READ_CACHE_LIMIT_BYTES = 32 * 1024 * 1024;
const HEARTBEAT_INTERVAL_MS = 100;
const HEARTBEAT_P95_LIMIT_MS = 500;
const HEARTBEAT_MAX_LIMIT_MS = 2000;

const CSC_PATH = path.join(
  process.env.WINDIR || "C:\\Windows",
  "Microsoft.NET",
  "Framework64",
  "v4.0.30319",
  "csc.exe",
);

const MONITOR_CS = String.raw`
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;

public class ProcMonitor {
    const uint TH32CS_SNAPPROCESS = 0x00000002;
    const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
    const uint PROCESS_VM_READ = 0x0010;
    const uint SYNCHRONIZE = 0x00100000;

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct PROCESSENTRY32 {
        public uint dwSize;
        public uint cntUsage;
        public uint th32ProcessID;
        public UIntPtr th32DefaultHeapID;
        public uint th32ModuleID;
        public uint cntThreads;
        public uint th32ParentProcessID;
        public int pcPriClassBase;
        public uint dwFlags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)]
        public string szExeFile;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct PROCESS_MEMORY_COUNTERS {
        public uint cb;
        public uint PageFaultCount;
        public UIntPtr PeakWorkingSetSize;
        public UIntPtr WorkingSetSize;
        public UIntPtr QuotaPeakPagedPoolUsage;
        public UIntPtr QuotaPagedPoolUsage;
        public UIntPtr QuotaPeakNonPagedPoolUsage;
        public UIntPtr QuotaNonPagedPoolUsage;
        public UIntPtr PagefileUsage;
        public UIntPtr PeakPagefileUsage;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct UNICODE_STRING {
        public ushort Length;
        public ushort MaximumLength;
        public IntPtr Buffer;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern IntPtr CreateToolhelp32Snapshot(uint dwFlags, uint th32ProcessID);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool Process32First(IntPtr hSnapshot, ref PROCESSENTRY32 lppe);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool Process32Next(IntPtr hSnapshot, ref PROCESSENTRY32 lppe);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, uint dwProcessId);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool CloseHandle(IntPtr hObject);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

    [DllImport("psapi.dll", SetLastError = true)]
    static extern bool GetProcessMemoryInfo(IntPtr hProcess, out PROCESS_MEMORY_COUNTERS ppsmemCounters, uint cb);

    [DllImport("ntdll.dll")]
    static extern int NtQueryInformationProcess(IntPtr ProcessHandle, int ProcessInformationClass, IntPtr ProcessInformation, uint ProcessInformationLength, out uint ReturnLength);

    class TrackedProc {
        public uint Pid;
        public uint ParentPid;
        public string Exe;
        public string CommandLine;
        public IntPtr Handle;
        public ulong PeakWorkingSetBytes;
        public ulong LastWorkingSetBytes;
        public bool Exited;
    }

    static string ReadCommandLine(IntPtr handle) {
        if (handle == IntPtr.Zero) return "";
        IntPtr buf = Marshal.AllocHGlobal(16384);
        try {
            uint need = 0;
            int status = NtQueryInformationProcess(handle, 60, buf, 16384, out need);
            if (status == 0) {
                var us = (UNICODE_STRING)Marshal.PtrToStructure(buf, typeof(UNICODE_STRING));
                if (us.Buffer != IntPtr.Zero && us.Length > 0) {
                    return Marshal.PtrToStringUni(us.Buffer, us.Length / 2);
                }
            }
        } catch {
        } finally {
            Marshal.FreeHGlobal(buf);
        }
        return "";
    }

    static void SampleMemory(TrackedProc tp) {
        if (tp.Handle == IntPtr.Zero) return;
        PROCESS_MEMORY_COUNTERS pmc;
        pmc.cb = (uint)Marshal.SizeOf(typeof(PROCESS_MEMORY_COUNTERS));
        if (GetProcessMemoryInfo(tp.Handle, out pmc, pmc.cb)) {
            ulong peak = pmc.PeakWorkingSetSize.ToUInt64();
            ulong ws = pmc.WorkingSetSize.ToUInt64();
            if (peak > tp.PeakWorkingSetBytes) tp.PeakWorkingSetBytes = peak;
            tp.LastWorkingSetBytes = ws;
        }
        if (!tp.Exited) {
            uint waitRes = WaitForSingleObject(tp.Handle, 0);
            if (waitRes == 0) {
                tp.Exited = true;
                if (GetProcessMemoryInfo(tp.Handle, out pmc, pmc.cb)) {
                    ulong peak = pmc.PeakWorkingSetSize.ToUInt64();
                    if (peak > tp.PeakWorkingSetBytes) tp.PeakWorkingSetBytes = peak;
                }
            }
        }
    }

    public static void Main(string[] args) {
        uint rootPid = uint.Parse(args[0]);
        var sync = new object();
        var knownPids = new HashSet<uint> { rootPid };
        var tracked = new Dictionary<uint, TrackedProc>();
        bool stopping = false;

        Thread poller = new Thread(() => {
            while (!stopping) {
                IntPtr snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
                if (snap != IntPtr.Zero && snap != (IntPtr)(-1)) {
                    try {
                        var entries = new List<PROCESSENTRY32>();
                        var pe = new PROCESSENTRY32();
                        pe.dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32));
                        if (Process32First(snap, ref pe)) {
                            do {
                                entries.Add(pe);
                            } while (Process32Next(snap, ref pe));
                        }
                        lock (sync) {
                            bool added = true;
                            while (added) {
                                added = false;
                                foreach (var e in entries) {
                                    if (knownPids.Contains(e.th32ParentProcessID) && !knownPids.Contains(e.th32ProcessID)) {
                                        knownPids.Add(e.th32ProcessID);
                                        IntPtr h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ | SYNCHRONIZE, false, e.th32ProcessID);
                                        if (h == IntPtr.Zero) {
                                            h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, false, e.th32ProcessID);
                                        }
                                        var tp = new TrackedProc {
                                            Pid = e.th32ProcessID,
                                            ParentPid = e.th32ParentProcessID,
                                            Exe = e.szExeFile ?? "",
                                            CommandLine = ReadCommandLine(h),
                                            Handle = h,
                                            PeakWorkingSetBytes = 0,
                                            LastWorkingSetBytes = 0,
                                            Exited = false
                                        };
                                        SampleMemory(tp);
                                        tracked[e.th32ProcessID] = tp;
                                        added = true;
                                    }
                                }
                            }
                            foreach (var tp in tracked.Values) {
                                SampleMemory(tp);
                            }
                        }
                    } finally {
                        CloseHandle(snap);
                    }
                }
                Thread.Sleep(10);
            }
        });
        poller.IsBackground = true;
        poller.Start();

        Console.Out.WriteLine("READY");
        Console.Out.Flush();

        var serializer = new JavaScriptSerializer();
        serializer.MaxJsonLength = 16 * 1024 * 1024;
        string line;
        while ((line = Console.In.ReadLine()) != null) {
            line = line.Trim();
            if (line == "snapshot") {
                var list = new List<Dictionary<string, object>>();
                lock (sync) {
                    foreach (var tp in tracked.Values) {
                        SampleMemory(tp);
                        list.Add(new Dictionary<string, object> {
                            { "pid", tp.Pid },
                            { "parentPid", tp.ParentPid },
                            { "exe", tp.Exe },
                            { "commandLine", tp.CommandLine },
                            { "peakWorkingSetBytes", tp.PeakWorkingSetBytes },
                            { "workingSetBytes", tp.LastWorkingSetBytes },
                            { "exited", tp.Exited }
                        });
                    }
                }
                Console.Out.WriteLine(serializer.Serialize(list));
                Console.Out.Flush();
            } else if (line == "stop") {
                break;
            }
        }

        stopping = true;
        poller.Join(1000);
        var finalList = new List<Dictionary<string, object>>();
        lock (sync) {
            foreach (var tp in tracked.Values) {
                SampleMemory(tp);
                finalList.Add(new Dictionary<string, object> {
                    { "pid", tp.Pid },
                    { "parentPid", tp.ParentPid },
                    { "exe", tp.Exe },
                    { "commandLine", tp.CommandLine },
                    { "peakWorkingSetBytes", tp.PeakWorkingSetBytes },
                    { "workingSetBytes", tp.LastWorkingSetBytes },
                    { "exited", tp.Exited }
                });
                if (tp.Handle != IntPtr.Zero) {
                    CloseHandle(tp.Handle);
                    tp.Handle = IntPtr.Zero;
                }
            }
        }
        Console.Out.WriteLine("FINAL:" + serializer.Serialize(finalList));
        Console.Out.Flush();
    }
}
`;

async function startProcessMonitor(tempDir, rootPid) {
  const csPath = path.join(tempDir, "win-proc-monitor.cs");
  const exePath = path.join(tempDir, "win-proc-monitor.exe");
  await fsp.writeFile(csPath, MONITOR_CS, "utf8");
  await execFileAsync(
    CSC_PATH,
    [
      "/nologo",
      "/target:exe",
      "/platform:x64",
      "/r:System.Web.Extensions.dll",
      `/out:${exePath}`,
      csPath,
    ],
    { windowsHide: true, timeout: 60_000 },
  );

  const child = spawn(exePath, [String(rootPid)], {
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });

  let stdoutBuf = "";
  const lineListeners = [];
  const waitForLine = () =>
    new Promise((resolve, reject) => {
      lineListeners.push({ resolve, reject });
    });

  child.stdout.on("data", (chunk) => {
    stdoutBuf += chunk.toString("utf8");
    let nl;
    while ((nl = stdoutBuf.indexOf("\n")) >= 0) {
      const line = stdoutBuf.slice(0, nl).replace(/\r$/, "");
      stdoutBuf = stdoutBuf.slice(nl + 1);
      if (!line.trim()) continue;
      const waiter = lineListeners.shift();
      if (waiter) waiter.resolve(line);
    }
  });
  child.once("exit", (code) => {
    while (lineListeners.length) {
      lineListeners.shift().reject(new Error(`Monitor exited (${code})`));
    }
  });

  const ready = await waitForLine();
  assert.equal(ready, "READY");

  return {
    async snapshot() {
      const next = waitForLine();
      child.stdin.write("snapshot\n");
      return JSON.parse(await next);
    },
    async stop() {
      const next = waitForLine();
      child.stdin.write("stop\n");
      const line = await next;
      await new Promise((resolve) => child.once("exit", resolve));
      assert.ok(line.startsWith("FINAL:"), "Expected FINAL monitor line");
      return JSON.parse(line.slice("FINAL:".length));
    },
  };
}

function classifyWorkerCommand(commandLine) {
  if (!commandLine) return "other";
  if (/index-worker\.mjs/i.test(commandLine)) return "index-worker";
  if (/report-worker\.mjs/i.test(commandLine)) return "report-worker";
  if (/breakdown-worker\.mjs/i.test(commandLine)) return "breakdown-worker";
  if (/windows-data-owner\.exe/i.test(commandLine)) return "windows-data-owner";
  if (/scan-worker\.mjs/i.test(commandLine)) return "scan-worker";
  return "other";
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1),
  );
  return Number(sorted[idx].toFixed(2));
}

async function generateDeterministicLegacyFixture({
  reportPath,
  scanId,
  root,
  realDirectories,
}) {
  const startedAt = "2026-12-15T08:00:00.000Z";
  const completedAt = "2026-12-15T08:02:30.000Z";
  const handle = await fsp.open(reportPath, "wx", 0o600);
  const hash = createHash("sha256");
  let bytesWritten = 0;
  let pending = "";

  const flush = async () => {
    if (!pending) return;
    const buf = Buffer.from(pending, "utf8");
    pending = "";
    hash.update(buf);
    let offset = 0;
    while (offset < buf.length) {
      const res = await handle.write(buf, offset, buf.length - offset);
      offset += res.bytesWritten;
    }
    bytesWritten += buf.length;
  };

  const append = async (str) => {
    pending += str;
    if (pending.length >= 256 * 1024) {
      await flush();
    }
  };

  try {
    await append(
      `{"id":${JSON.stringify(scanId)},"root":${JSON.stringify(root)},"name":"workspace","status":"completed","startedAt":${JSON.stringify(startedAt)},"completedAt":${JSON.stringify(completedAt)},"durationMs":150000,"totalBytes":5000000000,"fileCount":380000,"directoryCount":${DIRECTORY_ROW_COUNT},`,
    );

    // Ignorable legacy "files" array (~96 MiB)
    const filePad = "f".repeat(140);
    await append('"files":[');
    for (let i = 0; i < 380_000; i++) {
      if (i > 0) await append(",");
      const seg = String(i % 100).padStart(2, "0");
      const entryPath = `${root}\\legacy-${seg}\\${filePad}-${i}.bin`;
      await append(
        `{"path":${JSON.stringify(entryPath)},"bytes":4096,"ext":".bin"}`,
      );
    }
    await append("],");

    // Ignorable legacy "findings" array (~65 MiB)
    const findingPad = "g".repeat(130);
    await append('"findings":[');
    for (let i = 0; i < 240_000; i++) {
      if (i > 0) await append(",");
      const entryPath = `${root}\\finding-${findingPad}-${i}`;
      await append(
        `{"id":"finding-${i}","path":${JSON.stringify(entryPath)},"bytes":8192,"kind":"legacy"}`,
      );
    }
    await append("],");

    // Ignorable legacy "duplicateGroups" array (~65 MiB)
    const dupPad = "d".repeat(130);
    await append('"duplicateGroups":[');
    for (let i = 0; i < 230_000; i++) {
      if (i > 0) await append(",");
      const entryPath = `${root}\\dup-${dupPad}-${i}`;
      await append(
        `{"hash":"h-${i}","bytes":16384,"paths":[${JSON.stringify(entryPath)}]}`,
      );
    }
    await append("],");

    // 200,000 minimal directory rows (~36 MiB)
    await append('"directories":[');
    let writtenDirs = 0;
    for (const dir of realDirectories) {
      if (writtenDirs > 0) await append(",");
      await append(
        JSON.stringify({
          path: dir.path,
          bytes: dir.bytes,
          fileCount: dir.fileCount ?? 2,
          complete: true,
          estimated: false,
          hasGitFile: Boolean(dir.hasGitFile),
          directoryCount: dir.directoryCount ?? 1,
          measuredAt: completedAt,
        }),
      );
      writtenDirs += 1;
    }

    const remaining = DIRECTORY_ROW_COUNT - writtenDirs;
    for (let i = 0; i < remaining; i++) {
      await append(",");
      const bucket = String(i % 200).padStart(3, "0");
      const dirPath = `${root}\\bucket-${bucket}\\dir-${String(i).padStart(6, "0")}`;
      const rowBytes = 1000 + ((i * 7919) % 4_000_000);
      await append(
        `{"path":${JSON.stringify(dirPath)},"bytes":${rowBytes},"fileCount":1,"complete":true,"estimated":false,"hasGitFile":false,"directoryCount":1,"measuredAt":${JSON.stringify(completedAt)}}`,
      );
      writtenDirs += 1;
    }
    await append("],");

    // Trailing metadata (placed after directories to exercise two-pass Pass 1 validation)
    const options = {
      operation: "folder-sizes",
      folderScanMode: "fresh",
      folderMinBytes: 100,
      exclusions: [],
      skipCloud: true,
    };
    const folderSizing = {
      accountingVersion: 2,
      minimumBytes: 100,
      basis: "logical-file-entries",
      scopeComplete: true,
      matchingCount: DIRECTORY_ROW_COUNT,
      estimated: false,
    };
    await append(
      `"options":${JSON.stringify(options)},"folderSizing":${JSON.stringify(folderSizing)},"skipped":[],"errors":[],"notices":["Deterministic resource benchmark fixture."]}`,
    );

    await flush();
    await handle.sync();
    return {
      scanId,
      bytes: bytesWritten,
      sha256: hash.digest("hex"),
      rowCount: writtenDirs,
      startedAt,
      completedAt,
    };
  } finally {
    await handle.close();
  }
}

async function generateCompactReport({ reportPath, scanId, root }) {
  const startedAt = "2026-12-15T09:00:00.000Z";
  const completedAt = "2026-12-15T09:00:05.000Z";
  const dirs = [
    {
      path: root,
      bytes: 500_000_000,
      fileCount: 20,
      complete: true,
      estimated: false,
      hasGitFile: false,
      directoryCount: 100,
      measuredAt: completedAt,
    },
    ...Array.from({ length: 4000 }, (_, i) => ({
      path: `${root}\\compact-${i}-${"k".repeat(200)}`,
      bytes: 1000 + i,
      fileCount: 1,
      complete: true,
      estimated: false,
      hasGitFile: false,
      directoryCount: 1,
      measuredAt: completedAt,
    })),
  ];
  const report = {
    id: scanId,
    root,
    name: "workspace",
    status: "completed",
    startedAt,
    completedAt,
    durationMs: 5000,
    totalBytes: 500_000_000,
    fileCount: 4020,
    directoryCount: dirs.length,
    directories: dirs,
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
      matchingCount: dirs.length,
      estimated: false,
    },
    skipped: [],
    errors: [],
    notices: [],
  };
  await fsp.writeFile(reportPath, JSON.stringify(report), "utf8");
}

function createHeartbeat(intervalMs) {
  const delays = [];
  let expectedNext = performance.now() + intervalMs;
  const timer = setInterval(() => {
    const now = performance.now();
    const delay = Math.max(0, now - expectedNext);
    delays.push(delay);
    expectedNext = now + intervalMs;
  }, intervalMs);
  return {
    stop() {
      clearInterval(timer);
      const sorted = [...delays].sort((a, b) => a - b);
      const sum = delays.reduce((acc, v) => acc + v, 0);
      return {
        intervalMs,
        samples: delays.length,
        p50Ms: percentile(sorted, 50),
        p95Ms: percentile(sorted, 95),
        maxMs: sorted.length ? Number(sorted[sorted.length - 1].toFixed(2)) : 0,
        meanMs: delays.length ? Number((sum / delays.length).toFixed(2)) : 0,
      };
    },
  };
}

function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = fs.createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

async function runSlowStreamConsumer(port, urlPath, expectedBytes) {
  return await new Promise((resolve, reject) => {
    let totalBytes = 0;
    let chunks = 0;
    let pauses = 0;
    let maxReadableLength = 0;
    let maxHttpRssBytes = process.memoryUsage().rss;
    let settled = false;

    const req = http.get({ host: "127.0.0.1", port, path: urlPath }, (res) => {
      if (res.statusCode !== 200) {
        settled = true;
        reject(new Error(`Slow consumer unexpected status ${res.statusCode}`));
        return;
      }
      res.on("data", (chunk) => {
        totalBytes += chunk.length;
        chunks += 1;
        if (res.readableLength > maxReadableLength) {
          maxReadableLength = res.readableLength;
        }
        const rssNow = process.memoryUsage().rss;
        if (rssNow > maxHttpRssBytes) {
          maxHttpRssBytes = rssNow;
        }
        // Apply deliberate consumer pauses across the first 10 pauses (every 2 MiB) to prove backpressure.
        if (pauses < 10 && totalBytes >= (pauses + 1) * 2 * 1024 * 1024) {
          pauses += 1;
          res.pause();
          setTimeout(() => {
            if (!settled) res.resume();
          }, 45);
        }
      });
      res.on("end", () => {
        if (settled) return;
        settled = true;
        resolve({
          totalBytes,
          expectedBytes,
          chunks,
          pauses,
          maxReadableLength,
          maxHttpRssBytes,
        });
      });
      res.on("error", (err) => {
        if (settled) return;
        settled = true;
        reject(err);
      });
    });
    req.on("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

async function runStreamingScanCheck(port, urlPath, { expectedPrefix, expectedSuffix } = {}) {
  return await new Promise((resolve, reject) => {
    let totalBytes = 0;
    let head = "";
    let tail = "";
    const req = http.get({ host: "127.0.0.1", port, path: urlPath }, (res) => {
      if (res.statusCode !== 200) {
        reject(new Error(`Unexpected status ${res.statusCode} for ${urlPath}`));
        return;
      }
      res.on("data", (chunk) => {
        totalBytes += chunk.length;
        const text = chunk.toString("utf8");
        if (head.length < 128) {
          head += text.slice(0, 128 - head.length);
        }
        tail = (tail + text).slice(-128);
      });
      res.on("end", () => {
        if (expectedPrefix) {
          assert.ok(head.startsWith(expectedPrefix), `Expected prefix ${expectedPrefix}`);
        }
        if (expectedSuffix) {
          assert.ok(tail.endsWith(expectedSuffix), `Expected suffix ${expectedSuffix}`);
        }
        resolve({
          totalBytes,
          prefixMatched: Boolean(expectedPrefix && head.startsWith(expectedPrefix)),
          suffixMatched: Boolean(expectedSuffix && tail.endsWith(expectedSuffix)),
        });
      });
      res.on("error", reject);
    });
    req.on("error", reject);
  });
}

async function runCsvStreamVerification(port, urlPath, expectedDataRows) {
  return await new Promise((resolve, reject) => {
    let totalBytes = 0;
    let rowCount = 0;
    let prevBytes = Number.POSITIVE_INFINITY;
    let sawBom = false;
    let headerChecked = false;
    let sawFormulaNeutralized = false;
    let leftover = "";
    let firstBytes = Buffer.alloc(0);

    const processLine = (line) => {
      if (!headerChecked) {
        headerChecked = true;
        assert.equal(
          line,
          '"Folder path","Recursive logical bytes","Files","Coverage"',
        );
        return;
      }
      if (!line) return;
      rowCount += 1;
      // Parse 4-column quoted CSV row: "path","bytes","files","coverage"
      const parts = line.split('","');
      assert.equal(parts.length, 4, `Unexpected CSV line shape at row ${rowCount}`);
      const folderField = parts[0].slice(1);
      const bytesVal = Number(parts[1]);
      assert.ok(Number.isSafeInteger(bytesVal) && bytesVal > 100);
      assert.ok(
        bytesVal <= prevBytes,
        `CSV rows must be sorted descending: ${bytesVal} > ${prevBytes}`,
      );
      prevBytes = bytesVal;
      if (folderField.startsWith("'=SUM(A1)")) {
        sawFormulaNeutralized = true;
      }
    };

    const req = http.get({ host: "127.0.0.1", port, path: urlPath }, (res) => {
      if (res.statusCode !== 200) {
        reject(new Error(`CSV status ${res.statusCode}`));
        return;
      }
      res.on("data", (chunk) => {
        totalBytes += chunk.length;
        if (!sawBom && firstBytes.length < 3) {
          firstBytes = Buffer.concat([firstBytes, chunk]);
          if (firstBytes.length >= 3) {
            assert.equal(
              firstBytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])),
              true,
              "CSV must start with UTF-8 BOM",
            );
            sawBom = true;
          }
        }
        leftover += chunk.toString("utf8");
        if (leftover.startsWith("\uFEFF")) {
          leftover = leftover.slice(1);
        }
        let nl;
        while ((nl = leftover.indexOf("\r\n")) >= 0) {
          const line = leftover.slice(0, nl);
          leftover = leftover.slice(nl + 2);
          processLine(line);
        }
      });
      res.on("end", () => {
        if (leftover) processLine(leftover);
        assert.equal(sawBom, true);
        assert.equal(headerChecked, true);
        assert.equal(rowCount, expectedDataRows);
        assert.equal(sawFormulaNeutralized, true);
        resolve({ totalBytes, rowCount, sawFormulaNeutralized });
      });
      res.on("error", reject);
    });
    req.on("error", reject);
  });
}

function verifyIdleProofEviction() {
  let clock = 1_000_000;
  const timers = [];
  const store = createProofStore({
    ttlMs: 300_000,
    now: () => clock,
    setTimeout: (fn, delay) => {
      const handle = { fn, delay, cleared: false, unref() {} };
      timers.push(handle);
      return handle;
    },
    clearTimeout: (h) => {
      if (h) h.cleared = true;
    },
  });

  const payload = {
    runId: "idle-evict-run",
    routineId: "generated-output",
    policyVersion: 2,
    scanId: null,
    checkedAt: "2026-12-15T10:00:00.000Z",
    settingsKey: "k",
    reportOptions: { exclusions: [], skipCloud: true },
    records: {
      c1: {
        identity: "1:1:1:1",
        candidate: {
          id: "c1",
          path: "C:\\bench\\app\\dist",
          mode: "in-app",
          kind: "generated",
          cleanupSupported: true,
        },
      },
    },
  };
  const admitted = store.admit({ id: "idle-evict-run" }, payload);
  const initialBytes = store.totalBytes;
  assert.ok(initialBytes > 0);
  assert.equal(admitted.expiresAt, 1_300_000);
  assert.equal(timers[0].delay, 300_000);

  // Reading mid-way must not renew expiresAt.
  clock = 1_150_000;
  assert.equal(store.get("idle-evict-run").expiresAt, 1_300_000);
  assert.equal(timers.length, 1);

  // Advance to 300s idle expiry and fire timer without any new request.
  clock = 1_300_000;
  timers[0].fn();
  const afterBytes = store.totalBytes;
  const afterEntries = store.size;
  store.dispose();

  assert.equal(afterEntries, 0);
  assert.equal(afterBytes, 0);
  return { ttlMs: 300_000, initialBytes, afterBytes, afterEntries };
}

async function verifyRealTimerEviction() {
  const store = createProofStore({ ttlMs: 50 });
  store.admit(
    { id: "real-idle-run" },
    {
      runId: "real-idle-run",
      routineId: "npm-cache",
      policyVersion: 1,
      scanId: null,
      checkedAt: "2026-12-15T10:00:00.000Z",
      settingsKey: "k",
      reportOptions: { exclusions: [], skipCloud: true },
      records: {
        c1: {
          identity: "1:1:1:1",
          candidate: {
            id: "c1",
            path: "C:\\bench\\.caches\\npm",
            mode: "guided",
            cleanupSupported: false,
          },
        },
      },
    },
  );
  const before = store.totalBytes;
  assert.ok(before > 0);
  await new Promise((r) => setTimeout(r, 150));
  const after = store.totalBytes;
  const entries = store.size;
  store.dispose();
  assert.equal(entries, 0);
  assert.equal(after, 0);
  return { ttlMs: 50, initialBytes: before, afterBytes: after };
}

function estimateProofPayloadBytes(run, settingsKeyHash, reportOptions) {
  const records = Object.create(null);
  for (const c of run.candidates || []) {
    records[c.id] = {
      identity: "0:0:0:0",
      candidate: {
        id: c.id,
        path: c.path,
        mode: c.mode,
        ...(c.kind !== undefined ? { kind: c.kind } : {}),
        ...(c.label !== undefined ? { label: c.label } : {}),
        cleanupSupported: c.cleanupSupported,
        ...(c.blockedReason !== undefined
          ? { blockedReason: c.blockedReason }
          : {}),
      },
    };
  }
  const payload = {
    runId: run.id,
    routineId: run.routineId,
    policyVersion: run.policyVersion,
    scanId: run.scanId ?? null,
    checkedAt: run.checkedAt,
    expiresAt: Date.now() + 300_000,
    settingsKey: settingsKeyHash,
    reportOptions,
    records,
  };
  return Buffer.byteLength(JSON.stringify(payload), "utf8");
}

async function main() {
  if (process.platform !== "win32") {
    throw new Error("Native Windows resource benchmark requires win32.");
  }

  const prevUserProfile = process.env.USERPROFILE;
  const prevHome = process.env.HOME;
  const prevLocalAppData = process.env.LOCALAPPDATA;
  const realLocalAppData = prevLocalAppData || path.join(prevUserProfile || tmpdir(), "AppData", "Local");

  const temp = await fsp.mkdtemp(path.join(tmpdir(), "reclaim-res-bench-"));
  const root = path.join(temp, "workspace");
  const dataDir = path.join(temp, "data");
  const fakeHome = path.join(root, ".home");
  const fakeLocal = path.join(root, ".local");
  const distDir = path.join(root, "app", "dist");
  const ignoredDir = path.join(root, "app", "build");
  const unityLibDir = path.join(root, "unity-proj", "Library");
  const wtDir = path.join(root, "wt-feature");
  const npmCacheDir = path.join(root, ".caches", "npm-cache", "_cacache");
  const npmExecDir = path.join(root, ".caches", "npm-cache", "_npx");

  let app = null;
  let monitor = null;
  let heartbeat = null;
  const originalJsonParse = JSON.parse;
  const originalStructuredClone = globalThis.structuredClone;
  const originalReadFile = fsp.readFile;

  try {
    // Isolate defaultRoutineScopes() inside disposable workspace so live owner caches are never probed.
    process.env.USERPROFILE = fakeHome;
    process.env.HOME = fakeHome;
    process.env.LOCALAPPDATA = fakeLocal;

    for (const d of [
      root,
      dataDir,
      fakeHome,
      fakeLocal,
      distDir,
      ignoredDir,
      unityLibDir,
      path.join(root, "unity-proj", "Assets"),
      path.join(root, "unity-proj", "ProjectSettings"),
      npmCacheDir,
      npmExecDir,
    ]) {
      await fsp.mkdir(d, { recursive: true });
    }

    // Create default routine scope folders inside disposable fakeHome/fakeLocal so all 14 routines resolve within indexMeta.root.
    const scopeProbeDirs = new Set([npmCacheDir, npmExecDir]);
    for (const rid of [
      "unreal-ddc",
      "nvidia-shaders",
      "gradle-cache",
      "pnpm-store",
      "directx-shaders",
      "pip-cache",
      "nuget-http-cache",
      "windows-temporary",
      "unreal-zen",
    ]) {
      for (const s of defaultRoutineScopes(rid, {
        home: fakeHome,
        localAppData: fakeLocal,
      })) {
        await fsp.mkdir(s.path, { recursive: true });
        await fsp.writeFile(path.join(s.path, "entry.dat"), "bench");
        scopeProbeDirs.add(s.path);
      }
    }

    await fsp.writeFile(
      path.join(root, "app", "package.json"),
      JSON.stringify({ scripts: { build: "vite build" } }),
    );
    await fsp.writeFile(path.join(distDir, "bundle.js"), "console.log('bench');");
    await fsp.writeFile(path.join(ignoredDir, "out.bin"), "ignored-build");
    await fsp.writeFile(
      path.join(root, "unity-proj", "ProjectSettings", "ProjectVersion.txt"),
      "m_EditorVersion: 2022.3.10f1\n",
    );
    await fsp.writeFile(path.join(unityLibDir, "ArtifactDB"), "unity-cache");
    await fsp.writeFile(path.join(npmCacheDir, "cache-entry"), "npm-cache");
    await fsp.writeFile(path.join(npmExecDir, "exec-entry"), "npx-cache");

    execFileSync("git", ["-C", root, "init", "-b", "main"], { windowsHide: true });
    execFileSync("git", ["-C", root, "config", "user.email", "bench@example.invalid"], {
      windowsHide: true,
    });
    execFileSync("git", ["-C", root, "config", "user.name", "Benchmark"], {
      windowsHide: true,
    });
    await fsp.writeFile(path.join(root, ".gitignore"), "app/build/\n.caches/\n.home/\n.local/\n");
    execFileSync(
      "git",
      ["-C", root, "add", ".gitignore", "app/package.json", "unity-proj/ProjectSettings/ProjectVersion.txt"],
      { windowsHide: true },
    );
    execFileSync("git", ["-C", root, "commit", "-m", "init"], { windowsHide: true });
    execFileSync("git", ["-C", root, "worktree", "add", "-b", "wt-branch", wtDir], {
      windowsHide: true,
    });

    const scanId = "11111111-2222-4333-8444-555555555555";
    const missingId = "22222222-2222-4333-8444-555555555555";
    const corruptId = "33333333-2222-4333-8444-555555555555";
    const unsupportedId = "44444444-2222-4333-8444-555555555555";
    const compactId = "55555555-2222-4333-8444-555555555555";

    const realDirectories = [
      { path: root, bytes: 5_000_000_000, fileCount: 380_000, directoryCount: DIRECTORY_ROW_COUNT },
      { path: "=SUM(A1)", bytes: 4_500_000_000, fileCount: 2 },
      { path: distDir, bytes: 750_000_000, fileCount: 1 },
      { path: ignoredDir, bytes: 850_000_000, fileCount: 1 },
      { path: unityLibDir, bytes: 950_000_000, fileCount: 1 },
      { path: wtDir, bytes: 650_000_000, fileCount: 1, hasGitFile: true },
      ...[...scopeProbeDirs].map((p, idx) => ({
        path: p,
        bytes: 600_000_000 + idx * 1000,
        fileCount: 1,
      })),
    ];

    const reportPath = path.join(dataDir, `${scanId}.json`);
    const fixture = await generateDeterministicLegacyFixture({
      reportPath,
      scanId,
      root,
      realDirectories,
    });
    assert.ok(
      fixture.bytes >= MIN_FIXTURE_BYTES,
      `Fixture must be >= 256 MiB, got ${fixture.bytes}`,
    );
    assert.equal(fixture.rowCount, DIRECTORY_ROW_COUNT);

    await fsp.writeFile(path.join(dataDir, `${corruptId}.json`), "{broken-json", "utf8");
    await fsp.writeFile(
      path.join(dataDir, `${unsupportedId}.json`),
      JSON.stringify({
        id: unsupportedId,
        root,
        totalBytes: 100,
        options: { operation: "duplicates" },
        folderSizing: { accountingVersion: 1 },
        directories: [],
      }),
      "utf8",
    );
    await generateCompactReport({
      reportPath: path.join(dataDir, `${compactId}.json`),
      scanId: compactId,
      root,
    });

    await fsp.writeFile(
      path.join(dataDir, "state.json"),
      JSON.stringify({
        settings: { developmentRoots: [root], exclusions: [], skipCloud: true },
        scans: [
          {
            id: scanId,
            operation: "folder-sizes",
            root,
            name: "workspace",
            status: "completed",
            startedAt: fixture.startedAt,
            completedAt: fixture.completedAt,
            totalBytes: 5_000_000_000,
            fileCount: 380_000,
          },
          { id: missingId, operation: "folder-sizes", root },
          { id: corruptId, operation: "folder-sizes", root },
          { id: unsupportedId, operation: "folder-sizes", root },
          { id: compactId, operation: "folder-sizes", root },
        ],
        cleanups: [],
      }),
      "utf8",
    );

    // Start native Win32 child process monitor before launching createApp().
    monitor = await startProcessMonitor(temp, process.pid);

    clearReadCache();
    let readCachePeakBytes = 0;
    const sampleReadCache = () => {
      const s = getReadCacheStats();
      if (s.bytes > readCachePeakBytes) readCachePeakBytes = s.bytes;
      return s;
    };

    const parseViolations = [];
    const readViolations = [];
    const cloneViolations = [];
    let guardActive = false;

    JSON.parse = function guardedParse(text, reviver) {
      if (guardActive && typeof text === "string") {
        if (text.includes('"directories"')) {
          parseViolations.push('HTTP JSON.parse touched "directories" payload');
        } else if (Buffer.byteLength(text, "utf8") > 256 * 1024) {
          // Bounded queryIndex("ignored-candidates", maxDirectories: 10000) IPC response (~3.5 MB) is not a full report.
          const isBoundedIgnoredResult =
            text.startsWith('{"id":') &&
            text.includes('"candidates":[') &&
            !text.includes('"files":[') &&
            !text.includes('"findings":[') &&
            Buffer.byteLength(text, "utf8") <= 8 * 1024 * 1024;
          if (!isBoundedIgnoredResult) {
            parseViolations.push(
              `Oversized JSON.parse (${text.length} chars, prefix=${text.slice(0, 80)})`,
            );
          }
        }
      }
      return originalJsonParse.call(this, text, reviver);
    };

    fsp.readFile = async function guardedReadFile(target, ...rest) {
      if (
        guardActive &&
        typeof target === "string" &&
        path.resolve(target).toLowerCase() === path.resolve(reportPath).toLowerCase()
      ) {
        readViolations.push(`HTTP readFile touched raw report ${path.basename(target)}`);
      }
      return originalReadFile.call(this, target, ...rest);
    };

    globalThis.structuredClone = function guardedClone(value, options) {
      if (guardActive && value && typeof value === "object") {
        if (Array.isArray(value) && value.length > 5000) {
          cloneViolations.push(`Large structuredClone array (${value.length})`);
        } else if (Array.isArray(value.directories)) {
          cloneViolations.push("structuredClone touched report.directories");
        }
      }
      return originalStructuredClone.call(this, value, options);
    };

    const revealed = [];
    let overflowProbeMode = false;
    const overflowDirs = [];
    for (let i = 0; i < 200; i++) {
      const d = path.join(root, ".caches", "overflow-probe", `s-${i}`);
      await fsp.mkdir(d, { recursive: true });
      overflowDirs.push(d);
    }

    app = await createApp({
      dataDir,
      nativeCacheRoot: realLocalAppData,
      revealFolder: async (folder) => {
        revealed.push(folder);
      },
      routineProbe: async () => {
        if (overflowProbeMode) {
          return {
            scopes: overflowDirs.map((p) => ({
              routineId: "npm-cache",
              path: p,
              blockedReason: "B".repeat(45_000),
            })),
            notices: ["Overflow probe fixture."],
          };
        }
        return {
          scopes: [
            { routineId: "npm-cache", path: npmCacheDir },
            { routineId: "npm-exec-cache", path: npmExecDir },
          ],
          notices: ["Injected disposable benchmark probe."],
        };
      },
    });

    await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
    const port = app.server.address().port;
    const base = `http://127.0.0.1:${port}`;
    const state = originalJsonParse(await (await fetch(`${base}/api/state`)).text());
    const settingsKeyHash = createHash("sha256")
      .update(
        JSON.stringify({
          roots: [root],
          exclusions: [],
          skipCloud: true,
        }),
      )
      .digest("hex");

    const postJson = async (route, body) => {
      const res = await fetch(`${base}/api/${route}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Reclaim-Token": state.token,
        },
        body: JSON.stringify(body),
      });
      const text = await res.text();
      return { status: res.status, body: originalJsonParse(text) };
    };

    const catalog = originalJsonParse(
      await (await fetch(`${base}/api/routines`)).text(),
    );
    assert.equal(catalog.definitions.length, 14);

    // Start 100 ms HTTP event-loop heartbeat and HTTP-thread guard.
    guardActive = true;
    heartbeat = createHeartbeat(HEARTBEAT_INTERVAL_MS);

    // Phase A + B: 14 sequential POST /api/routines/run checks (first run lazily imports 256+ MiB fixture).
    const routineRuns = [];
    let cumulativeProofBytes = 0;
    let peakProofBytes = 0;
    const reportOpts = { exclusions: [], skipCloud: true };

    for (let i = 0; i < catalog.definitions.length; i++) {
      const def = catalog.definitions[i];
      const t0 = performance.now();
      const res = await postJson("routines/run", {
        routineId: def.id,
        scanId,
      });
      const elapsedMs = Number((performance.now() - t0).toFixed(2));
      assert.equal(
        res.status,
        200,
        `Routine ${def.id} failed with status ${res.status}: ${JSON.stringify(res.body)}`,
      );
      const run = res.body;
      const estimatedProofBytes = estimateProofPayloadBytes(
        run,
        settingsKeyHash,
        reportOpts,
      );
      cumulativeProofBytes += estimatedProofBytes;
      if (cumulativeProofBytes > peakProofBytes) {
        peakProofBytes = cumulativeProofBytes;
      }
      routineRuns.push({
        routineId: def.id,
        policyVersion: run.policyVersion,
        elapsedMs,
        candidateCount: run.candidates.length,
        estimatedProofBytes,
      });
      sampleReadCache();
    }
    assert.ok(
      peakProofBytes <= PROOF_BUDGET_LIMIT_BYTES,
      `Peak accounted proof payload ${peakProofBytes} exceeds 8 MiB`,
    );

    global.gc?.();
    const afterRoutinesMemory = process.memoryUsage();

    // Verify index metadata count matches 200,000 rows.
    const indexMeta = originalJsonParse(
      await originalReadFile(
        path.join(dataDir, "intelligence", `${scanId}.index.meta.json`),
        "utf8",
      ),
    );
    assert.equal(indexMeta.recordCount, DIRECTORY_ROW_COUNT);

    // Phase C: Representative bulk streams + deliberately slow consumer.
    const slowGet = await runSlowStreamConsumer(
      port,
      `/api/scans/${scanId}`,
      fixture.bytes,
    );
    assert.equal(slowGet.totalBytes, fixture.bytes);
    sampleReadCache();

    const exportJsonStream = await runStreamingScanCheck(
      port,
      `/api/scans/${scanId}/report.json`,
      {
        expectedPrefix: '{"scan":',
        expectedSuffix: ',"sizeBasis":"Logical bytes, not measured allocated disk savings"}',
      },
    );
    assert.ok(exportJsonStream.totalBytes > fixture.bytes);
    sampleReadCache();

    const csvStream = await runCsvStreamVerification(
      port,
      `/api/scans/${scanId}/report.csv`,
      DIRECTORY_ROW_COUNT,
    );
    sampleReadCache();

    // Phase D: Bounded lookups + PR #4 space breakdown.
    const ignored = await postJson("folders/ignored", {
      scanId,
      minimumBytes: 1000,
    });
    assert.equal(ignored.status, 200);
    assert.ok(ignored.body.targets.some((t) => t.path === ignoredDir));
    sampleReadCache();

    const inspected = await postJson("folders/inspect", {
      scanId,
      path: distDir,
    });
    assert.equal(inspected.status, 200);
    assert.equal(inspected.body.files.length, 1);

    const prepared = await postJson("cleanup/prepare", {
      scanId,
      directoryPath: distDir,
    });
    assert.equal(prepared.status, 200);
    assert.equal(prepared.body.path, distDir);

    const reveal = await postJson("reveal", {
      scanId,
      path: distDir,
    });
    assert.equal(reveal.status, 200);
    assert.deepEqual(revealed, [distDir]);

    const breakdown = await postJson(`scans/${scanId}/breakdown`, {});
    assert.equal(breakdown.status, 200);
    assert.equal(breakdown.body.scanId, scanId);
    const stateAfterBreakdown = originalJsonParse(
      await (await fetch(`${base}/api/state`)).text(),
    );
    assert.equal(
      stateAfterBreakdown.scans.find((s) => s.id === scanId)?.hasBreakdown,
      true,
    );

    // Phase E1: Pre-header worker error survival.
    const preHeaderMissing = await fetch(`${base}/api/scans/${missingId}`);
    const preHeaderCorrupt = await fetch(`${base}/api/scans/${corruptId}`);
    const preHeaderUnsupported = await fetch(`${base}/api/scans/${unsupportedId}`);
    assert.equal(preHeaderMissing.status, 404);
    assert.equal(preHeaderCorrupt.status, 400);
    assert.equal(preHeaderUnsupported.status, 400);

    // Phase E2: Mid-stream client abort & post-header worker termination survival.
    await new Promise((resolve, reject) => {
      const req = http.get(
        { host: "127.0.0.1", port, path: `/api/scans/${scanId}` },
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

    const postHeaderFailure = await new Promise((resolve, reject) => {
      let receivedBytes = 0;
      let killedPid = null;
      let sawEnd = false;
      let bodyTail = "";
      const req = http.get(
        { host: "127.0.0.1", port, path: `/api/scans/${scanId}` },
        (res) => {
          assert.equal(res.statusCode, 200);
          res.once("data", async (chunk) => {
            res.pause();
            receivedBytes += chunk.length;
            bodyTail = chunk.toString("utf8").slice(-128);
            try {
              const snap = await monitor.snapshot();
              const activeWorker = snap.find(
                (p) =>
                  !p.exited &&
                  classifyWorkerCommand(p.commandLine) === "report-worker",
              );
              if (activeWorker) {
                killedPid = activeWorker.pid;
                process.kill(killedPid, "SIGKILL");
              }
            } catch {}
            res.resume();
          });
          res.on("data", (chunk) => {
            receivedBytes += chunk.length;
            bodyTail = (bodyTail + chunk.toString("utf8")).slice(-128);
          });
          res.on("aborted", () => {
            resolve({ outcome: "aborted", killedPid, receivedBytes, bodyTail });
          });
          res.on("error", (err) => {
            resolve({
              outcome: `error:${err.code || err.message}`,
              killedPid,
              receivedBytes,
              bodyTail,
            });
          });
          res.on("end", () => {
            sawEnd = true;
            resolve({
              outcome: "ended-early",
              sawEnd,
              killedPid,
              receivedBytes,
              bodyTail,
            });
          });
        },
      );
      req.on("error", (err) => {
        resolve({ outcome: `req-error:${err.code || err.message}`, killedPid, receivedBytes, bodyTail });
      });
    });
    assert.ok(
      postHeaderFailure.receivedBytes < fixture.bytes,
      "Post-header worker termination must not appear as complete body",
    );
    assert.equal(
      postHeaderFailure.bodyTail.includes('"error"'),
      false,
      "Post-header worker failure must not append JSON error onto partial stream",
    );

    // Follow-up valid request survives cleanly after pre-header and post-header failures.
    const followUpCompact = await fetch(`${base}/api/scans/${compactId}`);
    assert.equal(followUpCompact.status, 200);
    assert.equal(originalJsonParse(await followUpCompact.text()).id, compactId);

    // Phase E3: Explicit 507 PROOF_BUDGET_EXCEEDED failure & survival.
    overflowProbeMode = true;
    const overflowRun = await postJson("routines/run", {
      routineId: "npm-cache",
      scanId,
    });
    assert.equal(overflowRun.status, 507);
    assert.equal(overflowRun.body.code, "PROOF_BUDGET_EXCEEDED");
    overflowProbeMode = false;

    const summariesAfterOverflow = originalJsonParse(
      await (await fetch(`${base}/api/routines/summaries`)).text(),
    );
    assert.ok(summariesAfterOverflow.summaries["generated-output"]);

    // Verify final read-cache peak and stop heartbeat.
    const finalReadCache = sampleReadCache();
    assert.ok(
      readCachePeakBytes <= READ_CACHE_LIMIT_BYTES,
      `Read cache peak ${readCachePeakBytes} exceeds 32 MiB`,
    );

    const heartbeatStats = heartbeat.stop();
    heartbeat = null;
    guardActive = false;

    assert.deepEqual(
      parseViolations,
      [],
      `HTTP-process JSON.parse violations: ${parseViolations.join("; ")}`,
    );
    assert.deepEqual(
      readViolations,
      [],
      `HTTP-process raw report read violations: ${readViolations.join("; ")}`,
    );
    assert.deepEqual(
      cloneViolations,
      [],
      `HTTP-process structuredClone violations: ${cloneViolations.join("; ")}`,
    );
    assert.ok(
      heartbeatStats.p95Ms <= HEARTBEAT_P95_LIMIT_MS,
      `Heartbeat p95 ${heartbeatStats.p95Ms} ms > ${HEARTBEAT_P95_LIMIT_MS} ms`,
    );
    assert.ok(
      heartbeatStats.maxMs <= HEARTBEAT_MAX_LIMIT_MS,
      `Heartbeat max ${heartbeatStats.maxMs} ms > ${HEARTBEAT_MAX_LIMIT_MS} ms`,
    );

    // Phase E4: Idle 300s proof eviction verification (deterministic clock/timer + live short-TTL timer).
    const idle300sEviction = verifyIdleProofEviction();
    const idleRealEviction = await verifyRealTimerEviction();

    // Verify original >= 256 MiB fixture remained byte-identical.
    const afterSha256 = await sha256File(reportPath);
    assert.equal(afterSha256, fixture.sha256, "Original scan report must remain byte-identical");

    await app.close();
    app = null;

    const processes = await monitor.stop();
    monitor = null;

    const isolatedWorkers = processes
      .map((p) => ({
        pid: p.pid,
        parentPid: p.parentPid,
        role: classifyWorkerCommand(p.commandLine),
        peakWorkingSetBytes: p.peakWorkingSetBytes,
        exited: p.exited,
      }))
      .filter((p) =>
        ["index-worker", "report-worker", "breakdown-worker"].includes(p.role),
      );

    assert.ok(
      isolatedWorkers.some((w) => w.role === "index-worker"),
      "Expected index-worker process metrics",
    );
    assert.ok(
      isolatedWorkers.some((w) => w.role === "report-worker"),
      "Expected report-worker process metrics",
    );
    assert.ok(
      isolatedWorkers.some((w) => w.role === "breakdown-worker"),
      "Expected breakdown-worker process metrics",
    );

    for (const w of isolatedWorkers) {
      assert.ok(
        w.peakWorkingSetBytes <= WORKER_WORKING_SET_LIMIT_BYTES,
        `Worker ${w.role} (pid ${w.pid}) peak working set ${w.peakWorkingSetBytes} exceeds 256 MiB`,
      );
    }

    const peakByRole = {};
    for (const w of isolatedWorkers) {
      if (
        !peakByRole[w.role] ||
        w.peakWorkingSetBytes > peakByRole[w.role].peakWorkingSetBytes
      ) {
        peakByRole[w.role] = {
          pid: w.pid,
          peakWorkingSetBytes: w.peakWorkingSetBytes,
          peakWorkingSetMiB: Number(
            (w.peakWorkingSetBytes / (1024 * 1024)).toFixed(2),
          ),
        };
      }
    }

    global.gc?.();
    const finalHttpMemory = process.memoryUsage();

    const receipt = {
      schema: "reclaim.evidence-resource-benchmark/1",
      recordedAt: new Date().toISOString(),
      nodeVersion: process.version,
      platform: process.platform,
      arch: process.arch,
      gcExposed: typeof global.gc === "function",
      fixture: {
        seed: SEED,
        scanId,
        bytes: fixture.bytes,
        mib: Number((fixture.bytes / (1024 * 1024)).toFixed(2)),
        directoryRowCount: fixture.rowCount,
        sha256: fixture.sha256,
        byteIdenticalAfterRun: afterSha256 === fixture.sha256,
      },
      limits: {
        workerWorkingSetMaxBytes: WORKER_WORKING_SET_LIMIT_BYTES,
        proofPayloadMaxBytes: PROOF_BUDGET_LIMIT_BYTES,
        readCacheMaxBytes: READ_CACHE_LIMIT_BYTES,
        heartbeatP95MaxMs: HEARTBEAT_P95_LIMIT_MS,
        heartbeatMaxMs: HEARTBEAT_MAX_LIMIT_MS,
      },
      workers: {
        count: isolatedWorkers.length,
        peakByRole,
        records: isolatedWorkers,
      },
      routines: {
        sequentialCount: routineRuns.length,
        peakAccountedProofBytes: peakProofBytes,
        peakAccountedProofMiB: Number(
          (peakProofBytes / (1024 * 1024)).toFixed(4),
        ),
        runs: routineRuns,
      },
      readCache: {
        peakBytes: readCachePeakBytes,
        peakMiB: Number((readCachePeakBytes / (1024 * 1024)).toFixed(4)),
        finalStats: finalReadCache,
      },
      idleProofEviction: {
        deterministic300s: idle300sEviction,
        realShortTimer: idleRealEviction,
      },
      streams: {
        slowConsumerGetReport: slowGet,
        exportJson: exportJsonStream,
        exportCsv: csvStream,
      },
      lookupsAndBreakdown: {
        ignoredMatches: ignored.body.targets.length,
        ignoredCoverage: ignored.body.coverage,
        inspectFiles: inspected.body.files.length,
        cleanupPrepared: prepared.body.path === distDir,
        revealedCount: revealed.length,
        breakdownGenerated: breakdown.body.scanId === scanId,
      },
      failureAndLimitSurvival: {
        preHeaderMissingStatus: preHeaderMissing.status,
        preHeaderCorruptStatus: preHeaderCorrupt.status,
        preHeaderUnsupportedStatus: preHeaderUnsupported.status,
        postHeaderWorkerKill: {
          outcome: postHeaderFailure.outcome,
          killedPid: postHeaderFailure.killedPid,
          receivedBytes: postHeaderFailure.receivedBytes,
          appendedErrorJson: postHeaderFailure.bodyTail.includes('"error"'),
        },
        proofBudgetExceededStatus: overflowRun.status,
        proofBudgetExceededCode: overflowRun.body.code,
        httpFollowUpHealthy: true,
      },
      httpProcess: {
        pid: process.pid,
        heartbeat: heartbeatStats,
        afterRoutinesMemory: {
          rssBytes: afterRoutinesMemory.rss,
          heapUsedBytes: afterRoutinesMemory.heapUsed,
          heapTotalBytes: afterRoutinesMemory.heapTotal,
        },
        finalMemory: {
          rssBytes: finalHttpMemory.rss,
          heapUsedBytes: finalHttpMemory.heapUsed,
          heapTotalBytes: finalHttpMemory.heapTotal,
        },
        instrumentationViolations: {
          jsonParse: parseViolations.length,
          rawFileRead: readViolations.length,
          structuredClone: cloneViolations.length,
        },
      },
    };

    const reviewDir = path.resolve(process.cwd(), "review");
    await fsp.mkdir(reviewDir, { recursive: true });
    const receiptPath = path.join(reviewDir, "evidence-resource-benchmark.json");
    await fsp.writeFile(receiptPath, JSON.stringify(receipt, null, 2), "utf8");

    console.log(
      JSON.stringify(
        {
          receiptPath: "review/evidence-resource-benchmark.json",
          fixtureMiB: receipt.fixture.mib,
          directoryRows: receipt.fixture.directoryRowCount,
          peakWorkersMiB: Object.fromEntries(
            Object.entries(peakByRole).map(([k, v]) => [k, v.peakWorkingSetMiB]),
          ),
          peakProofBytes,
          readCachePeakBytes,
          heartbeatP95Ms: heartbeatStats.p95Ms,
          heartbeatMaxMs: heartbeatStats.maxMs,
          workerCount: isolatedWorkers.length,
        },
        null,
        2,
      ),
    );
  } finally {
    globalThis.JSON.parse = originalJsonParse;
    globalThis.structuredClone = originalStructuredClone;
    fsp.readFile = originalReadFile;
    if (heartbeat) heartbeat.stop();
    if (app) await app.close().catch(() => {});
    if (monitor) await monitor.stop().catch(() => {});
    process.env.USERPROFILE = prevUserProfile;
    process.env.HOME = prevHome;
    process.env.LOCALAPPDATA = prevLocalAppData;
    await fsp.rm(temp, { recursive: true, force: true }).catch(() => {});
  }
}

await main();
