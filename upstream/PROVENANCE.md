# Vendored: Cloudflare computerd 0.2.1

- Upstream: https://github.com/cloudflare/computer (tag
  `@cloudflare/computer@0.2.1`, commit
  `849759bbfc23eafbe989b6b158e31ef60a4afb68`).
- Packages: `packages/computerd` (@cloudflare/computerd 0.2.1), `packages/rpc`
  (@cloudflare/computer-rpc 0.2.1), `packages/dofs` (@cloudflare/dofs 0.2.1).
  Upstream tests, `dist/` and `node_modules/` are omitted; the local DOFS schema
  contract test is listed below.
- License: MIT, Copyright (c) 2026 Cloudflare, Inc. The repository-root
  `LICENSE` (copied here) covers all three packages; `computerd` also declares
  MIT in its package.json.
- Why: `computerd` is not published to npm. Fungi runs it from source in
  `FUSE_MOUNT=shim` mode as a local Computer backend, so macOS works without a
  native binary or macFUSE. 0.2.1 matches the daemon in the Computer container
  image.
- Approved by Levi on 2026-09-28 ("If everything is MIT licensed, then yes, you
  have permission to copy it all").
- Local changes to these files must be listed below with a reason.

## Local changes

- `dofs/src/fs/{writeBuffer,writeFile}.ts`, `dofs/src/index.ts` and
  `rpc/src/{interface,server,sync-driver}.ts`: commit dirty open-file buffers
  before a sync snapshot, retain handles and dirty data on a failed commit,
  propagate shim reconciliation failure, and require a flush confirmation for a
  requested teardown checkpoint. Ordinary sync does not require that proof.
  A held RPC checkpoint now gates VFS mutations through the shared read-only
  guard and releases on capability disposal. Shim/disabled mounts refuse this
  operation because their external writers bypass the VFS.
  Owner Restart must not treat a partial save as safe to destroy. The host-side
  vendored protocol carries the same contract.

- `rpc/src/{client,server}.ts` and `rpc/package.json`: import capnweb as
  `@fungi.computer/capnweb`, the capnweb 0.12.0 fork with corrected tuple
  declarations, so computerd bundles the same capnweb as its Worker peers.
- `computerd/src/cli/computerd.ts`: call Botanical’s
  `enterComputerdRuntimePhase` hook after the mount and before creating runtime
  RPC. The container uses it to drop its bootstrap privileges; Local does not
  set `COMPUTER_RUNTIME_UID` and is unchanged.
- `computerd/src/fuse/driver.ts`: allow the container’s post-mount UID to access
  its root-created FUSE mount. File permissions still apply.
- CTO decision, 2026-10-02: use a privileged mount phase followed by an
  unprivileged runtime; retain `no-new-privs` and the unique UID’s hard process
  bound.
- `computerd/src/exec/runner.ts`: spawn each command's `/bin/sh` detached so it
  leads its own process group, and send kill, timeout and dispose signals to
  that whole group. Upstream signalled only the shell, so a server started by
  `cd <cwd> && <command>` or `<command> &` outlived Stop and kept its port.
  `test/computerd-runner.test.mjs` proves the server dies on kill and on
  timeout. Also signal the command's whole session with
  `pkill -<signal> -s <pid>` (the shell is a session leader, so its session id
  is its pid): a process that calls setpgid, such as `timeout`, leaves the
  shell's group but not its session, so group-only signals left it and any
  server it started running after Stop. A SIGKILL follows a terminating signal
  after the grace, whether or not the shell has exited by then. Where `pkill` is
  not installed only the group is signalled, and one error line says so (the
  Computer image installs procps). Finalise a command on its shell's `exit` plus
  `close` of its output pipes, bounded to 250 ms, then destroy the pipes: Node
  can deliver buffered output after `exit`, while a process the shell left
  running (a server, a daemon, a leaked `timeout` child) holds the pipes
  and kept writing into a closed record, whose append-after-exit error escaped
  the stream handler and took computerd down, leaving the Computer unable to
  confirm or start processes. Output that still arrives after the record closed
  is dropped.
- `dofs/src/schema/{index,core,sync}.ts`: keep the complete current v5 DDL for
  fresh workspaces and reject persisted versions other than fresh (0) or current
  (5); do not convert pre-launch layouts in place.
- `dofs/src/sync/watermarks.ts`: remove the obsolete v3-to-v4 migration
  reference; current backend cursors remain unchanged.
- `dofs/src/schema/index.test.ts` and `dofs/src/testing.ts`: test fresh
  creation, physical reopen, mount modes, backend sync cursors and rejection of
  incompatible versions; allow the SQLite test storage to use a file-backed
  database.
- `computerd/src/shim/shim.ts`: never read, write or delete through a link.
  Upstream walked the shared folder with `stat`, so a link was synced as a
  copy of what it points at (outside the folder too), and deleting a folder
  that held `docs -> ../important` emptied `important` on disk. A disk link is
  now a symlink entry (an absolute target inside the folder becomes
  relative); a path with a link or file as a parent on either side is left
  alone; files open with `O_NOFOLLOW`; a link the VFS makes reaches the disk
  only when its target stays inside the folder; a VFS folder that holds
  nothing the link's target lacks (a copy an older daemon made) gives way to
  the disk link; nothing the shim never synced is removed to make room; a
  folder the walk cannot read is not taken as deleted; and one failing entry
  is logged and skipped, so the watch loop, the reconcile and a flush keep
  going. `test/computerd-shim.test.mjs` runs the real shim against a real
  folder with the dofs sync driver and server.
- `dofs/src/sync/{paths,changes,apply}.ts`: a change whose path has a symlink
  as a parent on the receiving side is never applied through it. A delete
  there is skipped, and a write (the sender holds a real folder there)
  replaces only the link; a sender never offers a path under one of its own
  links as a live file. Upstream's `rm` and writes followed the link, so a
  replayed delete of `docs/keep.txt` deleted `important/keep.txt`. The same
  change is in `forks/cloudflare-computer/vendor/dofs`.

- The sync driver accepts a local AbortSignal for push and pull. Cancellation
  releases RPC/stream waits without moving a late cursor; buffered pull batches
  use the existing synchronous apply owner after a cancellation check. No
  AbortSignal crosses the RPC representation.
- `computerd/src/shim/shim.ts` and `rpc/src/{interface,server,sync-driver}.ts`:
  a reconcile returns what it could not put into the VFS, `fetchChanges` carries
  it as `unsavedFiles` (the first 20 paths and the count of all), and `pullOnce`
  returns it. `failed` counts the entries the VFS itself refused, so the host can
  treat the save as failed; a folder the VFS cannot create and a deletion it
  cannot make count too, and are tried again. Upstream logged such an entry with its path and reported a
  complete pull. The shim's log lines no longer carry paths. The same `rpc`
  change is in `forks/cloudflare-computer/vendor/rpc`, where `WorkspaceOptions`
  gains `onPulled`.
- `computerd/src/shim/shim.ts` and `rpc/src/{interface,server,sync-driver}.ts`: a
  full disk never leaves a cut-off file. Upstream wrote straight over the old
  file, the next reconcile stored the cut-off version as the owner's edit, and the
  push only logged it. A new file that does not fit is now removed again, and one
  that a program made there meanwhile is kept. A file that exists is written
  in place, so it stays the same file for programs that have it open and keeps
  its owner, mode, attributes and links; a file beside it, `.computerd-<uuid>.partial`, first proves that the
  disk has room, the new end is written before the old bytes, and a failure puts
  the old bytes back. That name is never synced; one a dead daemon left is
  removed after ten minutes. What the disk could not take is `unplacedFiles`,
  apart from `unsavedFiles` because the VFS holds it, and is tried again on each
  requested reconcile. A program's edit after a failed write, or while the room
  is proved, is the newer one and is saved. As in upstream, what a program writes
  during the write in place itself can be lost, an append for example, and a
  daemon that dies in it leaves parts of both versions on disk. The same `rpc`
  change is in `forks/cloudflare-computer/vendor/rpc`.
- `computerd/src/shim/shim.ts`: a deletion the VFS reports removes a disk entry
  only when it was synced. Upstream's watch loop heard of a deletion late, so a
  file that a program deleted and made again at once was removed from the disk.
- `computerd/src/shim/{shim,folder-watch}.ts`, `computerd/src/exec/runner.ts`,
  `computerd/src/cli/computerd.ts` and `rpc/src/server.ts`: the shim has no timer.
  Upstream walked the whole folder four times a second, 15 seconds of CPU a minute
  with 5,000 files on an attached machine that was not even connected. On a busy
  machine a walk took longer than the timer's step, the walks queued up, and a save
  waited behind all of them. A fetch
  walks the folder instead, unless no command ran since the last walk, that walk is
  under a minute old and the operating system reports no change since. It watches
  each folder on Linux (a quarter of the user's inotify watches at most) and the
  root on macOS, and is not believed on other volumes, after an error, before its
  first report, or once a walk found a change it had not named. `beforeFetch`
  learns whether the fetch is a last save, which always walks. A push looks at the
  folder the same way before it is applied (`beforeApply`): the timer used to take
  in a new file within 250 ms, and a pushed folder of the same name was refused by
  the disk when it had not. The walk asks for
  each file of a disk of this machine with `lstatSync`: through the thread pool
  that took five times the CPU. The same `rpc`
  change is in `forks/cloudflare-computer/vendor/rpc`.
- `dofs/src/fs/resolve.ts`: `CROSS JOIN` in `resolveViaCte`. SQLite's planner read
  every child of a folder to find one name, so a lookup took 4 ms in a folder of
  10,000 files. The same change is in `forks/cloudflare-computer/vendor/dofs`.
- `computerd/src/fuse/{store,vfs}.ts`, `computerd/src/cli/computerd.ts`,
  `dofs/src/{index,testing}.ts`: the store of files is an unnamed temporary file
  instead of memory. A project of 3 GB took 3.6 GB of memory, and the kernel ended
  the daemon on a Computer of 4 GB before anything was saved. Commands and their
  output stay in a store of their own in memory, so that one which makes room still
  runs when the disk is full. `gc`, which upstream never calls, clears old versions
  every ten minutes. A transaction that SQLite ended itself is not rolled back
  again: that error replaced "database or disk is full".
- `computerd/src/shim/{shim,file-chunks}.ts`, `computerd/src/fuse/store.ts`,
  `dofs/src/{provider,index}.ts` and `dofs/src/fs/writeFile.ts`: no file is
  loaded whole. Upstream held up to three copies of a file in memory while it
  saved it. Reads, compares, writes and the put-back of a failed write go one
  512 KiB chunk at a time, through `fileChunksSync`, `chunkSync`,
  `stageChunkSync`, `linkChunksSync` and `dropChunksSync`. What is stored and
  reported stays as before: a read takes the size the file has when it is opened
  (a file of size 0 is read to its end), keeps what is there when the file ends
  early, and reads on also when the file is renamed or deleted. The 2 GiB limit
  stays. Each piece is stored before the next is read, so reading a large file
  takes longer than one whole read did.
- The same files: chunks that no file took are removed at once, and their room
  goes back to the disk through `auto_vacuum = INCREMENTAL` and steps of 256
  pages. Never `FULL`: it moves pages inside the transaction that clears old
  versions, and the journal is in memory.
  `test/computerd-shim.test.mjs` covers both.
- computerd/src/cli/computerd.ts: /guest-room delegates only to
  Cordyceps' src/conversation-user.mjs, a versioned, bounded Node IPC door
  supplied by the Computer image's root supervisor. Without its running
  capability, the daemon returns unsupported. It never uses Runner, Files,
  image RPC, SSH or owner credentials for conversation-user work. Existing
  FUSE and owner command routes are unchanged.

- `computerd/src/shim/{shim,file-stamp,disk-writeback}.ts`: disk shadows compare
  size, device, inode and exact mtime/ctime nanoseconds. A fresh stamp is not
  reusable, even when a long walk or a wait later makes it old. A Linux walk
  fences each filesystem with coreutils `sync -f` (`syncfs`) before sampling
  stamps; other platforms keep the metadata walk without added fsync.
  On the pinned ext4 guest this re-protects dirty mapped pages so
  their next write updates timestamps again. Last saves walk metadata without
  reading every settled file. Outgoing writes and older shadows have no
  certified stamp until a fenced read. These shadows are memory-only: there
  is no persisted-data migration. `test/computerd-shim.test.mjs` includes the
  real daemon/SQLite regression; `scripts/prove-shim-writeback.mjs` qualifies
  the one-page mapped-write case on the pinned Docker guest kernel and ext4.
  The selected settling heuristic is strict age > 2s + size/(50MiB/s), measured
  before the fence/read. Shadows remember when each exact stamp was first
  seen at a fence. Only while ctime is ahead of the current fence does age use
  min(ctime, first-seen fence), so future ctimes after a clock rollback settle
  too. Otherwise ctime alone owns age, including writes during a long walk;
  an exact stamp change resets the observation window.
  Linux images/attached hosts must supply coreutils `sync` in PATH.
  The manual `--long-write` counterexample remains a known limit even
  after either writeback fence. tmpfs is not excluded by saved-folder mounts
  and does not have the ext4 mapped-write guarantee. macOS is not qualified.
  No process inspection or content fallback is added. The separate #3889 pause
  addresses writers during the final copy, not a previously miscertified stamp.
