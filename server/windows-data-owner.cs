using System;
using System.IO;
using System.Text;
using System.Threading;
using System.Diagnostics;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Web.Script.Serialization;

public static class WindowsDataOwner {
  static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = 1024 * 1024 };
  static readonly object StdoutLock = new object();
  static readonly object ChildrenLock = new object();
  static readonly IntPtr InvalidHandle = new IntPtr(-1);
  static readonly UTF8Encoding Utf8NoBom = new UTF8Encoding(false);

  const uint GENERIC_READ = 0x80000000;
  const uint GENERIC_WRITE = 0x40000000;
  const uint FILE_LIST_DIRECTORY = 0x00000001;
  const uint FILE_READ_ATTRIBUTES = 0x00000080;
  const uint FILE_SHARE_READ = 0x00000001;
  const uint FILE_SHARE_WRITE = 0x00000002;
  const uint OPEN_EXISTING = 3;
  const uint OPEN_ALWAYS = 4;
  const uint FILE_ATTRIBUTE_NORMAL = 0x00000080;
  const uint FILE_ATTRIBUTE_DIRECTORY = 0x00000010;
  const uint FILE_ATTRIBUTE_REPARSE_POINT = 0x00000400;
  const uint FILE_FLAG_BACKUP_SEMANTICS = 0x02000000;

  const uint PROCESS_DUP_HANDLE = 0x0040;
  const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
  const uint SYNCHRONIZE = 0x00100000;
  const uint DUPLICATE_CLOSE_SOURCE = 0x00000001;
  const uint DUPLICATE_SAME_ACCESS = 0x00000002;

  const uint CREATE_SUSPENDED = 0x00000004;
  const uint CREATE_UNICODE_ENVIRONMENT = 0x00000400;
  const uint EXTENDED_STARTUPINFO_PRESENT = 0x00080000;
  const uint CREATE_NO_WINDOW = 0x08000000;
  const uint STARTF_USESTDHANDLES = 0x00000100;
  const uint PROC_THREAD_ATTRIBUTE_HANDLE_LIST = 0x00020002;
  const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;

  const uint WAIT_OBJECT_0 = 0;
  const uint WAIT_TIMEOUT = 258;
  const uint INFINITE = 0xFFFFFFFF;
  const uint DRIVE_REMOTE = 4;
  const int ERROR_SHARING_VIOLATION = 32;
  const int ERROR_LOCK_VIOLATION = 33;

  [StructLayout(LayoutKind.Sequential)]
  struct FILE_ID_128 {
    public ulong LowPart;
    public ulong HighPart;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct FILE_ID_INFO {
    public ulong VolumeSerialNumber;
    public FILE_ID_128 FileId;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct FILETIME {
    public uint dwLowDateTime;
    public uint dwHighDateTime;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct BY_HANDLE_FILE_INFORMATION {
    public uint dwFileAttributes;
    public FILETIME ftCreationTime, ftLastAccessTime, ftLastWriteTime;
    public uint dwVolumeSerialNumber;
    public uint nFileSizeHigh, nFileSizeLow;
    public uint nNumberOfLinks;
    public uint nFileIndexHigh, nFileIndexLow;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct SECURITY_ATTRIBUTES {
    public uint nLength;
    public IntPtr lpSecurityDescriptor;
    [MarshalAs(UnmanagedType.Bool)]
    public bool bInheritHandle;
  }

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct STARTUPINFOW {
    public uint cb;
    public string lpReserved, lpDesktop, lpTitle;
    public uint dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
    public short wShowWindow, cbReserved2;
    public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
  }

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct STARTUPINFOEXW {
    public STARTUPINFOW StartupInfo;
    public IntPtr lpAttributeList;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct PROCESS_INFORMATION {
    public IntPtr hProcess, hThread;
    public uint dwProcessId, dwThreadId;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct JOBOBJECT_BASIC_ACCOUNTING_INFORMATION {
    public long TotalUserTime, TotalKernelTime, ThisPeriodTotalUserTime, ThisPeriodTotalKernelTime;
    public uint TotalPageFaultCount, TotalProcesses, ActiveProcesses, TotalTerminatedProcesses;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct JOBOBJECT_BASIC_LIMIT_INFORMATION {
    public long PerProcessUserTimeLimit, PerJobUserTimeLimit;
    public uint LimitFlags;
    public UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize;
    public uint ActiveProcessLimit;
    public UIntPtr Affinity;
    public uint PriorityClass, SchedulingClass;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct IO_COUNTERS {
    public ulong a, b, c, d, e, f;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
    public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
    public IO_COUNTERS IoInfo;
    public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed;
  }

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern uint GetFileAttributesW(string lpFileName);

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern uint GetDriveTypeW(string lpRootPathName);

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool GetVolumeInformationW(string root, StringBuilder label, uint labelLen, out uint serial, out uint maxComp, out uint flags, StringBuilder fsName, uint fsLen);

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern IntPtr CreateFileW(string lpFileName, uint dwDesiredAccess, uint dwShareMode, ref SECURITY_ATTRIBUTES lpSecurityAttributes, uint dwCreationDisposition, uint dwFlagsAndAttributes, IntPtr hTemplateFile);

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern IntPtr CreateFileW(string lpFileName, uint dwDesiredAccess, uint dwShareMode, IntPtr lpSecurityAttributes, uint dwCreationDisposition, uint dwFlagsAndAttributes, IntPtr hTemplateFile);

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern uint GetFinalPathNameByHandleW(IntPtr hFile, StringBuilder lpszFilePath, uint cchFilePath, uint dwFlags);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool GetFileInformationByHandleEx(IntPtr hFile, int infoClass, out FILE_ID_INFO info, uint bufferSize);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool GetFileInformationByHandle(IntPtr hFile, out BY_HANDLE_FILE_INFORMATION info);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, uint dwProcessId);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool GetProcessTimes(IntPtr hProcess, out FILETIME creation, out FILETIME exit, out FILETIME kernel, out FILETIME user);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool DuplicateHandle(IntPtr hSourceProcessHandle, IntPtr hSourceHandle, IntPtr hTargetProcessHandle, out IntPtr lpTargetHandle, uint dwDesiredAccess, bool bInheritHandle, uint dwOptions);

  [DllImport("kernel32.dll")]
  static extern IntPtr GetCurrentProcess();

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool CloseHandle(IntPtr hObject);

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern IntPtr CreateJobObjectW(IntPtr lpJobAttributes, string lpName);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool SetInformationJobObject(IntPtr hJob, int infoClass, ref JOBOBJECT_EXTENDED_LIMIT_INFORMATION info, uint length);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool IsProcessInJob(IntPtr hProcess, IntPtr hJob, out bool result);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool QueryInformationJobObject(IntPtr hJob, int infoClass, out JOBOBJECT_BASIC_ACCOUNTING_INFORMATION info, uint length, IntPtr returnLength);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool TerminateJobObject(IntPtr hJob, uint exitCode);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool InitializeProcThreadAttributeList(IntPtr lpAttributeList, int dwAttributeCount, uint dwFlags, ref IntPtr lpSize);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool UpdateProcThreadAttribute(IntPtr lpAttributeList, uint dwFlags, IntPtr Attribute, IntPtr lpValue, IntPtr cbSize, IntPtr lpPreviousValue, IntPtr lpReturnSize);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern void DeleteProcThreadAttributeList(IntPtr lpAttributeList);

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool CreateProcessW(string lpApplicationName, StringBuilder lpCommandLine, IntPtr lpProcessAttributes, IntPtr lpThreadAttributes, bool bInheritHandles, uint dwCreationFlags, IntPtr lpEnvironment, string lpCurrentDirectory, ref STARTUPINFOEXW lpStartupInfo, out PROCESS_INFORMATION lpProcessInformation);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern uint ResumeThread(IntPtr hThread);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool TerminateProcess(IntPtr hProcess, uint exitCode);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool GetExitCodeProcess(IntPtr hProcess, out uint exitCode);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern uint WaitForMultipleObjects(uint nCount, IntPtr[] lpHandles, bool bWaitAll, uint dwMilliseconds);

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern IntPtr CreateEventW(IntPtr lpEventAttributes, bool bManualReset, bool bInitialState, string lpName);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool SetEvent(IntPtr hEvent);

  sealed class ChildRecord {
    public string Id;
    public uint Pid;
    public IntPtr Handle;
    public string Creation;
    public bool Exited;
    public uint ExitCode;
  }

  static IntPtr hDir = InvalidHandle;
  static IntPtr hLease = InvalidHandle;
  static IntPtr hParent = IntPtr.Zero;
  static IntPtr hJob = IntPtr.Zero;
  static IntPtr hStopEvent = IntPtr.Zero;
  static IntPtr nodeLeaseHandle = IntPtr.Zero;
  static IntPtr nodeDirHandle = IntPtr.Zero;
  static volatile bool cleanClosing = false;
  static volatile bool handlesClosed = false;
  static readonly List<ChildRecord> Children = new List<ChildRecord>();

  static string ExtendedPath(string p) {
    return p.StartsWith("\\\\?\\", StringComparison.Ordinal) ? p : "\\\\?\\" + p;
  }

  static string StripExtendedPrefix(string p) {
    if (p.StartsWith("\\\\?\\UNC\\", StringComparison.OrdinalIgnoreCase)) return "\\\\" + p.Substring(8);
    if (p.StartsWith("\\\\?\\", StringComparison.Ordinal)) return p.Substring(4);
    return p;
  }

  static void Emit(Dictionary<string, object> payload) {
    string line = Json.Serialize(payload);
    lock (StdoutLock) {
      Console.Out.WriteLine(line);
      Console.Out.Flush();
    }
  }

  static Dictionary<string, object> Dict(params object[] pairs) {
    var d = new Dictionary<string, object>();
    for (int i = 0; i < pairs.Length; i += 2) d[(string)pairs[i]] = pairs[i + 1];
    return d;
  }

  static string GetCreationIdentity(IntPtr processHandle) {
    FILETIME c, e, k, u;
    if (!GetProcessTimes(processHandle, out c, out e, out k, out u)) {
      throw new IOException("GetProcessTimes failed Win32=" + Marshal.GetLastWin32Error());
    }
    return (((ulong)c.dwHighDateTime << 32) | c.dwLowDateTime).ToString();
  }

  static string GetFinalDosPath(IntPtr handle) {
    var sb = new StringBuilder(32768);
    uint len = GetFinalPathNameByHandleW(handle, sb, (uint)sb.Capacity, 0);
    if (len == 0 || len >= sb.Capacity) {
      throw new IOException("GetFinalPathNameByHandleW failed Win32=" + Marshal.GetLastWin32Error());
    }
    return StripExtendedPrefix(sb.ToString(0, (int)len));
  }

  static Dictionary<string, object> GetFileIdentity(IntPtr handle) {
    FILE_ID_INFO id;
    if (!GetFileInformationByHandleEx(handle, 18, out id, (uint)Marshal.SizeOf(typeof(FILE_ID_INFO)))) {
      throw new IOException("GetFileInformationByHandleEx(FileIdInfo) failed Win32=" + Marshal.GetLastWin32Error());
    }
    return Dict(
      "volume", id.VolumeSerialNumber.ToString("x"),
      "fileId", id.FileId.HighPart.ToString("x16") + id.FileId.LowPart.ToString("x16")
    );
  }

  static void VerifyNoReparseChain(string dirPath) {
    for (string cur = dirPath; !string.IsNullOrEmpty(cur);) {
      uint attrs = GetFileAttributesW(ExtendedPath(cur));
      if (attrs == 0xFFFFFFFF) {
        throw new IOException("Missing path component Win32=" + Marshal.GetLastWin32Error());
      }
      if ((attrs & FILE_ATTRIBUTE_DIRECTORY) == 0) {
        throw new IOException("Path component is not a directory");
      }
      if ((attrs & FILE_ATTRIBUTE_REPARSE_POINT) != 0) {
        throw new IOException("Reparse point refused on directory or ancestor");
      }
      string parent = Path.GetDirectoryName(cur);
      if (string.IsNullOrEmpty(parent) || parent == cur) break;
      cur = parent;
    }
  }

  static void VerifyArtifactNotReparse(string filePath) {
    uint attrs = GetFileAttributesW(ExtendedPath(filePath));
    if (attrs == 0xFFFFFFFF) return;
    if ((attrs & FILE_ATTRIBUTE_REPARSE_POINT) != 0 || (attrs & FILE_ATTRIBUTE_DIRECTORY) != 0) {
      throw new IOException("Ownership or state artifact is a link or directory");
    }
  }

  static uint QueryJobActiveCount() {
    if (hJob == IntPtr.Zero) return 0;
    JOBOBJECT_BASIC_ACCOUNTING_INFORMATION acct;
    if (!QueryInformationJobObject(hJob, 1, out acct, (uint)Marshal.SizeOf(typeof(JOBOBJECT_BASIC_ACCOUNTING_INFORMATION)), IntPtr.Zero)) {
      throw new IOException("QueryInformationJobObject failed Win32=" + Marshal.GetLastWin32Error());
    }
    return acct.ActiveProcesses;
  }

  static bool AllChildrenExited() {
    lock (ChildrenLock) {
      foreach (var c in Children) {
        if (WaitForSingleObject(c.Handle, 0) != WAIT_OBJECT_0) return false;
      }
      return true;
    }
  }

  static void CloseParentDuplicates() {
    if (hParent == IntPtr.Zero) return;
    IntPtr cur = GetCurrentProcess();
    if (nodeLeaseHandle != IntPtr.Zero) {
      IntPtr tmp;
      if (DuplicateHandle(hParent, nodeLeaseHandle, cur, out tmp, 0, false, DUPLICATE_CLOSE_SOURCE)) {
        CloseHandle(tmp);
      }
      nodeLeaseHandle = IntPtr.Zero;
    }
    if (nodeDirHandle != IntPtr.Zero) {
      IntPtr tmp;
      if (DuplicateHandle(hParent, nodeDirHandle, cur, out tmp, 0, false, DUPLICATE_CLOSE_SOURCE)) {
        CloseHandle(tmp);
      }
      nodeDirHandle = IntPtr.Zero;
    }
  }

  static void ReleaseLocalHandles() {
    if (handlesClosed) return;
    handlesClosed = true;
    if (hLease != InvalidHandle && hLease != IntPtr.Zero) {
      CloseHandle(hLease);
      hLease = InvalidHandle;
    }
    if (hDir != InvalidHandle && hDir != IntPtr.Zero) {
      CloseHandle(hDir);
      hDir = InvalidHandle;
    }
    if (hJob != IntPtr.Zero) {
      CloseHandle(hJob);
      hJob = IntPtr.Zero;
    }
    lock (ChildrenLock) {
      foreach (var c in Children) {
        if (c.Handle != IntPtr.Zero) {
          CloseHandle(c.Handle);
          c.Handle = IntPtr.Zero;
        }
      }
    }
    if (hParent != IntPtr.Zero) {
      CloseHandle(hParent);
      hParent = IntPtr.Zero;
    }
    if (hStopEvent != IntPtr.Zero) {
      CloseHandle(hStopEvent);
      hStopEvent = IntPtr.Zero;
    }
  }

  static void MonitorParentDeath() {
    IntPtr[] waitHandles = new IntPtr[] { hParent, hStopEvent };
    uint res = WaitForMultipleObjects(2, waitHandles, false, INFINITE);
    if (res == WAIT_OBJECT_0 && !cleanClosing) {
      // Parent Node process exited unexpectedly: terminate owned Job and wait for verified drain before releasing handles.
      if (hJob != IntPtr.Zero) {
        TerminateJobObject(hJob, 1);
      }
      while (true) {
        if (AllChildrenExited() && QueryJobActiveCount() == 0) break;
        Thread.Sleep(10);
      }
      ReleaseLocalHandles();
      Environment.Exit(0);
    }
  }

  static string QuoteWindowsArg(string arg) {
    if (arg == null) arg = "";
    if (arg.Length > 0 && arg.IndexOfAny(new char[] { ' ', '\t', '\n', '\v', '"' }) < 0) {
      return arg;
    }
    var sb = new StringBuilder("\"");
    int backslashes = 0;
    foreach (char c in arg) {
      if (c == '\\') {
        backslashes++;
      } else if (c == '"') {
        sb.Append('\\', backslashes * 2 + 1);
        sb.Append('"');
        backslashes = 0;
      } else {
        if (backslashes > 0) {
          sb.Append('\\', backslashes);
          backslashes = 0;
        }
        sb.Append(c);
      }
    }
    if (backslashes > 0) sb.Append('\\', backslashes * 2);
    sb.Append('"');
    return sb.ToString();
  }

  static IntPtr BuildEnvironmentBlock(Dictionary<string, object> envObj, out GCHandle pinnedHandle) {
    pinnedHandle = default(GCHandle);
    if (envObj == null) return IntPtr.Zero;
    var sorted = new SortedDictionary<string, string>(StringComparer.OrdinalIgnoreCase);
    foreach (var kv in envObj) {
      if (kv.Key != null && kv.Value != null) {
        sorted[kv.Key] = Convert.ToString(kv.Value);
      }
    }
    var sb = new StringBuilder();
    foreach (var kv in sorted) {
      sb.Append(kv.Key).Append('=').Append(kv.Value).Append('\0');
    }
    sb.Append('\0');
    byte[] bytes = Encoding.Unicode.GetBytes(sb.ToString());
    pinnedHandle = GCHandle.Alloc(bytes, GCHandleType.Pinned);
    return pinnedHandle.AddrOfPinnedObject();
  }

  static IntPtr OpenInheritablePipe(string pipePath, uint access) {
    var sa = new SECURITY_ATTRIBUTES {
      nLength = (uint)Marshal.SizeOf(typeof(SECURITY_ATTRIBUTES)),
      lpSecurityDescriptor = IntPtr.Zero,
      bInheritHandle = true
    };
    IntPtr h = CreateFileW(pipePath, access, 0, ref sa, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, IntPtr.Zero);
    if (h == InvalidHandle) {
      throw new IOException("Failed to open child stdio pipe Win32=" + Marshal.GetLastWin32Error());
    }
    return h;
  }

  static void HandleSpawnChild(string cmdId, Dictionary<string, object> cmd) {
    string childId = Convert.ToString(cmd["childId"]);
    string exe = Convert.ToString(cmd["exe"]);
    string cwd = cmd.ContainsKey("cwd") && cmd["cwd"] != null ? Convert.ToString(cmd["cwd"]) : null;
    var rawArgs = cmd.ContainsKey("args") && cmd["args"] != null ? (System.Collections.ArrayList)cmd["args"] : new System.Collections.ArrayList();
    string stdinPipe = Convert.ToString(cmd["stdinPipe"]);
    string stdoutPipe = Convert.ToString(cmd["stdoutPipe"]);
    string stderrPipe = Convert.ToString(cmd["stderrPipe"]);
    Dictionary<string, object> envObj = cmd.ContainsKey("env") && cmd["env"] is Dictionary<string, object> ? (Dictionary<string, object>)cmd["env"] : null;

    var cmdLine = new StringBuilder(QuoteWindowsArg(exe));
    foreach (object a in rawArgs) {
      cmdLine.Append(' ').Append(QuoteWindowsArg(Convert.ToString(a)));
    }

    IntPtr hIn = InvalidHandle, hOut = InvalidHandle, hErr = InvalidHandle;
    IntPtr attrList = IntPtr.Zero;
    GCHandle handleListPin = default(GCHandle);
    GCHandle envPin = default(GCHandle);
    PROCESS_INFORMATION pi = new PROCESS_INFORMATION();
    bool processCreated = false;

    try {
      hIn = OpenInheritablePipe(stdinPipe, GENERIC_READ);
      hOut = OpenInheritablePipe(stdoutPipe, GENERIC_WRITE);
      hErr = OpenInheritablePipe(stderrPipe, GENERIC_WRITE);

      IntPtr[] inheritList = new IntPtr[] { hIn, hOut, hErr };
      handleListPin = GCHandle.Alloc(inheritList, GCHandleType.Pinned);

      IntPtr listSize = IntPtr.Zero;
      InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref listSize);
      attrList = Marshal.AllocHGlobal(listSize);
      if (!InitializeProcThreadAttributeList(attrList, 1, 0, ref listSize)) {
        throw new IOException("InitializeProcThreadAttributeList failed Win32=" + Marshal.GetLastWin32Error());
      }
      if (!UpdateProcThreadAttribute(attrList, 0, (IntPtr)PROC_THREAD_ATTRIBUTE_HANDLE_LIST, handleListPin.AddrOfPinnedObject(), (IntPtr)(inheritList.Length * IntPtr.Size), IntPtr.Zero, IntPtr.Zero)) {
        throw new IOException("UpdateProcThreadAttribute failed Win32=" + Marshal.GetLastWin32Error());
      }

      var siEx = new STARTUPINFOEXW();
      siEx.StartupInfo.cb = (uint)Marshal.SizeOf(typeof(STARTUPINFOEXW));
      siEx.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
      siEx.StartupInfo.hStdInput = hIn;
      siEx.StartupInfo.hStdOutput = hOut;
      siEx.StartupInfo.hStdError = hErr;
      siEx.lpAttributeList = attrList;

      IntPtr envPtr = BuildEnvironmentBlock(envObj, out envPin);
      uint creationFlags = CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT | EXTENDED_STARTUPINFO_PRESENT | CREATE_NO_WINDOW;
      if (!CreateProcessW(exe, cmdLine, IntPtr.Zero, IntPtr.Zero, true, creationFlags, envPtr, cwd, ref siEx, out pi)) {
        throw new IOException("CreateProcessW failed Win32=" + Marshal.GetLastWin32Error());
      }
      processCreated = true;
    } finally {
      if (hIn != InvalidHandle) CloseHandle(hIn);
      if (hOut != InvalidHandle) CloseHandle(hOut);
      if (hErr != InvalidHandle) CloseHandle(hErr);
      if (attrList != IntPtr.Zero) {
        DeleteProcThreadAttributeList(attrList);
        Marshal.FreeHGlobal(attrList);
      }
      if (handleListPin.IsAllocated) handleListPin.Free();
      if (envPin.IsAllocated) envPin.Free();
    }

    try {
      if (!AssignProcessToJobObject(hJob, pi.hProcess)) {
        throw new IOException("AssignProcessToJobObject failed Win32=" + Marshal.GetLastWin32Error());
      }
      bool inJob;
      if (!IsProcessInJob(pi.hProcess, hJob, out inJob) || !inJob) {
        throw new IOException("Child process failed Job containment verification");
      }
      IntPtr childLease, childDir;
      IntPtr cur = GetCurrentProcess();
      if (!DuplicateHandle(cur, hLease, pi.hProcess, out childLease, 0, false, DUPLICATE_SAME_ACCESS) ||
          !DuplicateHandle(cur, hDir, pi.hProcess, out childDir, 0, false, DUPLICATE_SAME_ACCESS)) {
        throw new IOException("DuplicateHandle into child failed Win32=" + Marshal.GetLastWin32Error());
      }
      string childCreation = GetCreationIdentity(pi.hProcess);
      if (ResumeThread(pi.hThread) == 0xFFFFFFFF) {
        throw new IOException("ResumeThread failed Win32=" + Marshal.GetLastWin32Error());
      }
      CloseHandle(pi.hThread);
      pi.hThread = IntPtr.Zero;

      var rec = new ChildRecord {
        Id = childId,
        Pid = pi.dwProcessId,
        Handle = pi.hProcess,
        Creation = childCreation,
        Exited = false,
        ExitCode = 0
      };
      lock (ChildrenLock) {
        Children.Add(rec);
      }

      Emit(Dict("type", "response", "id", cmdId, "ok", true, "pid", rec.Pid, "creation", rec.Creation));

      var waiter = new Thread(() => {
        WaitForSingleObject(rec.Handle, INFINITE);
        uint exitCode = 0;
        GetExitCodeProcess(rec.Handle, out exitCode);
        rec.ExitCode = exitCode;
        rec.Exited = true;
        if (!cleanClosing) {
          try {
            Emit(Dict("type", "child-exited", "childId", rec.Id, "pid", rec.Pid, "exitCode", exitCode));
          } catch {}
        }
      });
      waiter.IsBackground = true;
      waiter.Start();
    } catch (Exception e) {
      if (processCreated) {
        TerminateProcess(pi.hProcess, 1);
        if (pi.hThread != IntPtr.Zero) CloseHandle(pi.hThread);
        CloseHandle(pi.hProcess);
      }
      Emit(Dict("type", "response", "id", cmdId, "ok", false, "code", "CHILD_SPAWN_FAILED", "error", e.Message));
    }
  }

  static void HandleKillChild(string cmdId, Dictionary<string, object> cmd) {
    string childId = Convert.ToString(cmd["childId"]);
    ChildRecord target = null;
    lock (ChildrenLock) {
      foreach (var c in Children) {
        if (c.Id == childId) { target = c; break; }
      }
    }
    if (target == null) {
      Emit(Dict("type", "response", "id", cmdId, "ok", true));
      return;
    }
    if (WaitForSingleObject(target.Handle, 0) != WAIT_OBJECT_0) {
      TerminateProcess(target.Handle, 1);
      WaitForSingleObject(target.Handle, 5000);
    }
    Emit(Dict("type", "response", "id", cmdId, "ok", true, "exited", WaitForSingleObject(target.Handle, 0) == WAIT_OBJECT_0));
  }

  static int RunSupervisor(string[] args) {
    if (args.Length != 3) {
      Emit(Dict("type", "error", "code", "NATIVE_ADAPTER_FAILURE", "message", "Invalid supervisor arguments."));
      return 2;
    }
    uint parentPid;
    if (!uint.TryParse(args[1], out parentPid) || parentPid == 0) {
      Emit(Dict("type", "error", "code", "NATIVE_ADAPTER_FAILURE", "message", "Invalid parent PID."));
      return 2;
    }

    string fullDataDir;
    try {
      fullDataDir = Path.GetFullPath(args[2]);
      if (fullDataDir.Length < 3 || fullDataDir[1] != ':' || fullDataDir[2] != '\\') {
        throw new IOException("Data directory must be on a local drive.");
      }
      string driveRoot = Path.GetPathRoot(fullDataDir);
      if (GetDriveTypeW(driveRoot) == DRIVE_REMOTE) {
        throw new IOException("Network drives are unsupported for single-writer ownership.");
      }
      uint serial, maxComp, flags;
      var fs = new StringBuilder(128);
      if (!GetVolumeInformationW(driveRoot, null, 0, out serial, out maxComp, out flags, fs, (uint)fs.Capacity) ||
          !string.Equals(fs.ToString(), "NTFS", StringComparison.OrdinalIgnoreCase)) {
        throw new IOException("Local NTFS volume is required for single-writer ownership.");
      }
      VerifyNoReparseChain(fullDataDir);
      foreach (string name in new string[] { "owner.lease", "state.json", "state.previous.json", "owner-lifecycle.json" }) {
        VerifyArtifactNotReparse(Path.Combine(fullDataDir, name));
      }
    } catch (Exception e) {
      Emit(Dict("type", "error", "code", "UNSAFE_DATA_DIRECTORY", "message", e.Message));
      return 12;
    }

    hDir = CreateFileW(ExtendedPath(fullDataDir), FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE, IntPtr.Zero, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS, IntPtr.Zero);
    if (hDir == InvalidHandle) {
      int err = Marshal.GetLastWin32Error();
      Emit(Dict("type", "error", "code", "NATIVE_ADAPTER_FAILURE", "nativeError", err, "message", "Could not pin data directory handle Win32=" + err));
      return 11;
    }

    string leasePath = Path.Combine(fullDataDir, "owner.lease");
    hLease = CreateFileW(ExtendedPath(leasePath), GENERIC_READ | GENERIC_WRITE, 0, IntPtr.Zero, OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL, IntPtr.Zero);
    if (hLease == InvalidHandle) {
      int err = Marshal.GetLastWin32Error();
      CloseHandle(hDir);
      hDir = InvalidHandle;
      if (err == ERROR_SHARING_VIOLATION || err == ERROR_LOCK_VIOLATION) {
        Emit(Dict("type", "error", "code", "DATA_DIRECTORY_IN_USE", "nativeError", err, "message", "Data directory is already owned by another active Reclaim process."));
        return 10;
      }
      Emit(Dict("type", "error", "code", "NATIVE_ADAPTER_FAILURE", "nativeError", err, "message", "Could not acquire owner.lease Win32=" + err));
      return 11;
    }

    Dictionary<string, object> dirId, leaseId;
    string parentCreation;
    try {
      string finalDir = GetFinalDosPath(hDir);
      string finalLease = GetFinalDosPath(hLease);
      if (!string.Equals(finalDir.TrimEnd('\\'), fullDataDir.TrimEnd('\\'), StringComparison.OrdinalIgnoreCase) ||
          !string.Equals(finalLease, leasePath, StringComparison.OrdinalIgnoreCase)) {
        throw new IOException("Canonical handle identity mismatch.");
      }
      BY_HANDLE_FILE_INFORMATION leaseInfo;
      if (!GetFileInformationByHandle(hLease, out leaseInfo)) {
        throw new IOException("GetFileInformationByHandle failed Win32=" + Marshal.GetLastWin32Error());
      }
      if ((leaseInfo.dwFileAttributes & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DIRECTORY)) != 0 || leaseInfo.nNumberOfLinks != 1) {
        throw new IOException("owner.lease must be a singly-linked regular file.");
      }
      dirId = GetFileIdentity(hDir);
      leaseId = GetFileIdentity(hLease);

      hParent = OpenProcess(PROCESS_DUP_HANDLE | PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, false, parentPid);
      if (hParent == IntPtr.Zero || WaitForSingleObject(hParent, 0) != WAIT_TIMEOUT) {
        throw new IOException("Parent Node process unavailable Win32=" + Marshal.GetLastWin32Error());
      }
      parentCreation = GetCreationIdentity(hParent);

      IntPtr cur = GetCurrentProcess();
      if (!DuplicateHandle(cur, hLease, hParent, out nodeLeaseHandle, 0, false, DUPLICATE_SAME_ACCESS) ||
          !DuplicateHandle(cur, hDir, hParent, out nodeDirHandle, 0, false, DUPLICATE_SAME_ACCESS)) {
        throw new IOException("DuplicateHandle into Node parent failed Win32=" + Marshal.GetLastWin32Error());
      }

      hJob = CreateJobObjectW(IntPtr.Zero, null);
      if (hJob == IntPtr.Zero) {
        throw new IOException("CreateJobObjectW failed Win32=" + Marshal.GetLastWin32Error());
      }
      var limits = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
      limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
      if (!SetInformationJobObject(hJob, 9, ref limits, (uint)Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION)))) {
        throw new IOException("SetInformationJobObject failed Win32=" + Marshal.GetLastWin32Error());
      }

      hStopEvent = CreateEventW(IntPtr.Zero, true, false, null);
      if (hStopEvent == IntPtr.Zero) {
        throw new IOException("CreateEventW failed Win32=" + Marshal.GetLastWin32Error());
      }
    } catch (Exception e) {
      CloseParentDuplicates();
      ReleaseLocalHandles();
      Emit(Dict("type", "error", "code", "UNSAFE_DATA_DIRECTORY", "message", e.Message));
      return 12;
    }

    var parentMonitor = new Thread(MonitorParentDeath);
    parentMonitor.IsBackground = true;
    parentMonitor.Start();

    Emit(Dict(
      "type", "acquired",
      "dataDir", fullDataDir,
      "parentPid", parentPid,
      "parentCreation", parentCreation,
      "nodeLeaseHandle", nodeLeaseHandle.ToInt64().ToString(),
      "nodeDirHandle", nodeDirHandle.ToInt64().ToString(),
      "physicalIdentity", dirId,
      "leaseIdentity", leaseId
    ));

    try {
      string line;
      while ((line = Console.In.ReadLine()) != null) {
        if (string.IsNullOrWhiteSpace(line)) continue;
        Dictionary<string, object> cmd;
        try {
          cmd = Json.Deserialize<Dictionary<string, object>>(line);
        } catch (Exception e) {
          Emit(Dict("type", "error", "code", "INVALID_COMMAND", "message", e.Message));
          continue;
        }
        string cmdId = cmd != null && cmd.ContainsKey("id") ? Convert.ToString(cmd["id"]) : "";
        string op = cmd != null && cmd.ContainsKey("cmd") ? Convert.ToString(cmd["cmd"]) : "";
        if (op == "spawn-child") {
          HandleSpawnChild(cmdId, cmd);
        } else if (op == "kill-child") {
          HandleKillChild(cmdId, cmd);
        } else if (op == "drain-status") {
          bool exited = AllChildrenExited();
          uint active = QueryJobActiveCount();
          Emit(Dict("type", "response", "id", cmdId, "ok", true, "allExited", exited, "activeProcesses", active));
        } else if (op == "close") {
          bool exited = AllChildrenExited();
          uint active = QueryJobActiveCount();
          if (!exited || active != 0) {
            Emit(Dict("type", "response", "id", cmdId, "ok", false, "code", "DRAIN_INCOMPLETE", "allExited", exited, "activeProcesses", active, "error", "Active child processes remain."));
            continue;
          }
          cleanClosing = true;
          if (hStopEvent != IntPtr.Zero) SetEvent(hStopEvent);
          CloseParentDuplicates();
          ReleaseLocalHandles();
          Emit(Dict("type", "response", "id", cmdId, "ok", true));
          return 0;
        } else {
          Emit(Dict("type", "response", "id", cmdId, "ok", false, "code", "UNKNOWN_COMMAND", "error", "Unknown supervisor command."));
        }
      }
      // stdin closed without explicit close command: wait for parent exit to preserve kernel handles until parent finishes draining.
      if (hParent != IntPtr.Zero) {
        WaitForSingleObject(hParent, INFINITE);
      }
      if (hJob != IntPtr.Zero) TerminateJobObject(hJob, 1);
      while (!AllChildrenExited() || QueryJobActiveCount() != 0) Thread.Sleep(10);
      ReleaseLocalHandles();
      return 0;
    } catch (Exception e) {
      Emit(Dict("type", "error", "code", "SUPERVISOR_ERROR", "message", e.Message));
      if (hParent != IntPtr.Zero) WaitForSingleObject(hParent, INFINITE);
      if (hJob != IntPtr.Zero) TerminateJobObject(hJob, 1);
      while (!AllChildrenExited() || QueryJobActiveCount() != 0) Thread.Sleep(10);
      ReleaseLocalHandles();
      return 1;
    }
  }

  static int RunCloseHandles(string[] args) {
    if (args.Length != 5) return 2;
    uint pid;
    long leaseVal, dirVal;
    if (!uint.TryParse(args[1], out pid) || !long.TryParse(args[3], out leaseVal) || !long.TryParse(args[4], out dirVal)) return 2;
    string expectedCreation = args[2];
    IntPtr proc = OpenProcess(PROCESS_DUP_HANDLE | PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
    if (proc == IntPtr.Zero) return 3;
    try {
      if (GetCreationIdentity(proc) != expectedCreation) return 4;
      IntPtr cur = GetCurrentProcess();
      IntPtr tmp;
      if (leaseVal != 0 && DuplicateHandle(proc, new IntPtr(leaseVal), cur, out tmp, 0, false, DUPLICATE_CLOSE_SOURCE)) {
        CloseHandle(tmp);
      }
      if (dirVal != 0 && DuplicateHandle(proc, new IntPtr(dirVal), cur, out tmp, 0, false, DUPLICATE_CLOSE_SOURCE)) {
        CloseHandle(tmp);
      }
      return 0;
    } finally {
      CloseHandle(proc);
    }
  }

  static int RunCheckLease(string[] args) {
    if (args.Length != 2) return 2;
    string fullDataDir = Path.GetFullPath(args[1]);
    string leasePath = Path.Combine(fullDataDir, "owner.lease");
    uint attrs = GetFileAttributesW(ExtendedPath(leasePath));
    if (attrs == 0xFFFFFFFF) {
      Emit(Dict("exists", false, "held", false));
      return 0;
    }
    if ((attrs & FILE_ATTRIBUTE_REPARSE_POINT) != 0 || (attrs & FILE_ATTRIBUTE_DIRECTORY) != 0) {
      Emit(Dict("exists", true, "held", true, "unsafe", true));
      return 1;
    }
    IntPtr h = CreateFileW(ExtendedPath(leasePath), GENERIC_READ | GENERIC_WRITE, 0, IntPtr.Zero, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, IntPtr.Zero);
    if (h == InvalidHandle) {
      int err = Marshal.GetLastWin32Error();
      Emit(Dict("exists", true, "held", err == ERROR_SHARING_VIOLATION || err == ERROR_LOCK_VIOLATION, "nativeError", err));
      return 0;
    }
    CloseHandle(h);
    Emit(Dict("exists", true, "held", false));
    return 0;
  }

  public static int Main(string[] args) {
    Console.InputEncoding = Utf8NoBom;
    Console.OutputEncoding = Utf8NoBom;
    if (args.Length == 0) return 2;
    if (args[0] == "supervisor") return RunSupervisor(args);
    if (args[0] == "close-handles") return RunCloseHandles(args);
    if (args[0] == "check-lease") return RunCheckLease(args);
    return 2;
  }
}
