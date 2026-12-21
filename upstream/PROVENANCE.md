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
