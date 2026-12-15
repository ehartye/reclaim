# Data-directory owner lifetime qualification

This document records the F03 single-writer data-directory ownership qualification
and production contract for Reclaim on **Windows local NTFS (unprivileged)**.

## Settled mechanism and verdict: Validated

1. **Canonicalization & unsafe-link refusal**: Before acquiring ownership or reading
   `state.json`, `server/data-ownership.mjs` and `server/windows-data-owner.cs`
   verify that the target `dataDir`, every ancestor, and existing ownership/state
   artifacts (`owner.lease`, `state.json`, `state.previous.json`,
   `owner-lifecycle.json`) contain no symbolic links or reparse points, and reside
   on a local NTFS volume.
2. **Physical directory pin + exclusive lease**: The native supervisor opens:
   - `<dataDir>` with `FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES` and
     `FILE_SHARE_READ | FILE_SHARE_WRITE` (**omitting `FILE_SHARE_DELETE`**), which
     causes Windows NTFS to refuse rename/move/delete of `dataDir` and all
     ancestor directories while held.
   - `<dataDir>\owner.lease` with `GENERIC_READ | GENERIC_WRITE` and `dwShareMode = 0`.
   Both handles are verified via `GetFinalPathNameByHandleW` and
   `GetFileInformationByHandleEx(FileIdInfo)`.
3. **Node owner retention & child Job containment**:
   - The native supervisor duplicates **both** `owner.lease` and the no-delete
     `dataDir` pin into the parent `node.exe` process via `DuplicateHandle` before
     `createApp()` reads `state.json`. Helper termination cannot release kernel
     ownership while `node.exe` drains admitted work.
   - Child workers spawned through `owner.spawnOwnedChild()` are created with
     `CREATE_SUSPENDED`, assigned and verified inside an owned
     `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` Job Object, receive duplicated handles
     to `owner.lease` and the `dataDir` pin, and communicate over framed NDJSON
     `stdin`/`stdout` pipes.
   - If the Node parent exits unexpectedly, the supervisor terminates the owned
     Job, waits until all children exit and `ActiveProcesses == 0`, and only then
     releases its handles.
   - If the supervisor exits unexpectedly, `node.exe` stops admissions, cancels
     active work, awaits full drain (`writeChain`, workers, cleanups, children),
     and only then invokes `windows-data-owner.exe close-handles` to release its
     duplicated handles.
4. **Compiled binary cache**: `server/windows-data-owner.cs` is compiled once per
   SHA-256 into `%LOCALAPPDATA%\Reclaim\native-cache\<sha256_16>\windows-data-owner.exe`
   (outside `dataDir` and tracked repository paths).
5. **State persistence and explicit recovery (`server/state-store.mjs`, `server/state-recovery.mjs`)**:
   - Distinguishes `missing-first-use`, `valid`, `invalid`, `unsupported`, and
     `ambiguous` startup states without mutating or resetting corrupt/ambiguous files.
   - Writes `state.json` via unique `state.<uuid>.tmp` + `sync()` + atomic
     `rename()` while rotating the prior validated state to `state.previous.json`.
   - Tracks `owner-lifecycle.json` (`"active"` on startup, `"clean"` only after
     verified drain). Unclean exits or unacknowledged `"started"`/`"partial"`
     cleanups surface `recoveryNotice` on `GET /api/state` and refuse destructive
     cleanup endpoints with HTTP `409` (`RECOVERY_ACK_REQUIRED`) until
     `POST /api/recovery/acknowledge`.
   - Provides read-only `inspectDataDirectory` and explicit archived
     `restorePreviousState` recovery.

## Verification commands

```powershell
node --test tests/data-owner-lifetime-qualification.test.mjs
node --test tests/data-owner-reference-qualification.test.mjs
node --test tests/data-ownership.test.mjs tests/state-recovery.test.mjs
```

All 16 required qualification categories in
[qualification.json](data-owner-lifetime/qualification.json) and
[ownership-contract.json](data-owner-lifetime/ownership-contract.json) pass with
verdict **Validated** for the Windows local NTFS unprivileged lane. Non-Windows,
non-NTFS, network, and reparse/symlink paths fail closed.
