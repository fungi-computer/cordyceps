// Userspace bidirectional sync between the @platformatic/vfs store
// and a real directory on the host filesystem. Used when FUSE is
// unavailable (no /dev/fuse, no macFUSE) and the user has opted in
// via FUSE_MOUNT=shim. Explicitly not production-grade: races between
// writers across the seam are resolved on the next reconcile tick,
// with VFS winning ties.
//
// Model:
//
//   - A "shadow" snapshot records what we last successfully synced.
//     File shadows hold a content digest and an exact disk stamp with its
//     first-seen fence and settlement state.
//
//   - VFS -> disk runs off vfs.watchAsync("/", { recursive: true }).
//     On each event we read the VFS, write the host fs, and update
//     the shadow to match what we just wrote.
//
//   - Disk -> VFS runs when a peer fetches. We walk the
//     host directory, diff it against the shadow, and push any new
//     or changed entries into the VFS. Deletes are inferred from
//     shadow keys that no longer exist on disk.
//
// Loop suppression falls out of the shadow: after writing in either
// direction the shadow matches both sides, so the next walk on the
// opposite side sees no diff and emits nothing.
//
// No timer (Botanical local change): upstream walked the whole folder four
// times a second, a quarter of a core with 5,000 files, also while nobody was
// connected. Nobody reads the VFS between two fetches, so a fetch walks. One
// that only looks for edits skips the walk while the operating system
// reports none (folder-watch.ts). A daemon that syncs by itself with an
// upstream still needs the timer.
//
// Links (Botanical local change): a link on disk is a symlink entry in
// the VFS, never the files it points at. Nothing reads, writes or
// deletes through a link: the disk walk uses lstat, a path whose
// parent on either side is not a real folder is left alone, files open
// with O_NOFOLLOW, and a link the VFS creates reaches the disk only
// when its target stays inside the mount. One entry that fails is
// skipped, so the watch loop and the reconcile keep running.
//
// Unsaved entries (Botanical local change): what a reconcile could not put
// into the VFS is returned to the caller, which tells the person who owns the
// files. A cause that is not the file's own is counted apart, as `failed`. File
// names are theirs, so no log line here carries a path or an error message that
// quotes one.
//
// Chunked files (Botanical local change): upstream loaded a whole file, several
// copies of one. Files are read, compared, written and restored one chunk at a
// time (file-chunks.ts).
//
// Whole files only (Botanical local change): a full disk never leaves a cut-off
// version for the next reconcile to take as an edit. A new file that does not
// fit is removed again. A file that exists is written in place, so a program
// that has it open keeps the same file, but only once the disk has shown room
// for it. What the disk could not take is
// remembered as `unwritten`, reported as `unplacedFiles` and tried again on the
// next requested reconcile.
//
// Disk stamps (Botanical local change): size, device, inode, mtimeNs and
// ctimeNs. Before reading/certifying disk bytes, syncfs fences each Linux
// filesystem once; other platforms retain the metadata walk without fsync. On ext4, writeback re-protects
// mapped pages, making their next write update the times again. A stamp fresh
// at the fence remains uncertain, including when a long walk reaches it late.
// Age uses ctime; only ctime ahead of the current fence uses first-seen fallback.
// Settlement requires age > 2s + size/(50MiB/s), a heuristic, not a proof that
// an in-flight write has ended. Such a file is read again; waiting cannot
// certify the earlier read. A last
// save always walks, but never rereads settled content solely because it is
// the last save. This is still a live copy, not an atomic database snapshot.

import { randomUUID } from "node:crypto";
import { constants as fsConstants, type Dirent, lstatSync } from "node:fs";
import {
  lstat as fsLstat,
  mkdir as fsMkdir,
  open as fsOpen,
  readdir as fsReaddir,
  readlink as fsReadlink,
  realpath as fsRealpath,
  rm as fsRm,
  symlink as fsSymlink,
  unlink as fsUnlink,
  writeFile as fsWriteFile,
  type FileHandle,
} from "node:fs/promises";
import { join, posix } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { UNSAVED_PATHS_MAX, type LeftBehind } from "@cloudflare/computer-rpc";
import {
  DEFAULT_IGNORE,
  isIgnored,
  type SQLiteWorkspaceProvider,
} from "@cloudflare/dofs";
import type { NodeVirtualFileSystem } from "../fuse/vfs.js";
import {
  type Chunk,
  contentsOf,
  digestOf,
  diskHolds,
  READ_NO_FOLLOW,
  readFully,
  type StagedChunk,
  stageFile,
  zeros,
} from "./file-chunks.js";
import { type FolderId, FolderWatch, FULL_CHECK_MS } from "./folder-watch.js";
import { type FileStamp, fileStamp, sameStamp, settledStamp } from "./file-stamp.js";
import { WritebackPass } from "./disk-writeback.js";

export interface ShimMount {
  unmount(): Promise<void>;
  /**
   * Block until the on-disk tree at `mountPoint` reflects the
   * VFS's current state. Called by the SyncRPC `push` handler
   * after applying a peer batch so a subsequent `shell.exec` is
   * guaranteed to see the just-pushed files — the watcher-driven
   * VFS→disk path is async, and reads from spawned processes go
   * against the real fs.
   *
   * Walks the VFS tree and calls `syncVfsPathToDisk` for every
   * entry. The shadow short-circuits files that already match,
   * so flushing twice in a row is cheap.
   */
  flush(): Promise<void>;
  /**
   * Block until the VFS reflects the on-disk tree's current state.
   * Called by the SyncRPC `fetchChanges` handler right before it
   * computes the change set the puller will see, so a
   * `Workspace.pull()` issued after `shell.exec` returns observes
   * files the exec'd process wrote.
   *
   * With `commandRanAt`, a `performance.now()`, the walk is skipped when the
   * last one is newer than that and the operating system vouches that nothing in the folder changed
   * since, for a minute at most. Leave it out for a last save.
   *
   * Serialised through the shim's mutex. Idempotent on a clean tree.
   * Resolves to what the VFS could not take: files too large for one
   * read (2 GiB), files and folders the daemon may not read, and
   * entries in conflict with a VFS change. Listed apart, as `unplacedFiles`, is
   * what the disk could not take from the VFS, after one more try: the VFS holds
   * that version, and programs here do not see it. Sockets, pipes, devices and
   * the paths sync ignores are not files to save and are not listed.
   * Anything else that goes wrong, such as a VFS that is out of memory, is
   * counted in `failed` too: everything that could be saved still is, but the
   * caller must not take this for a complete save.
   */
  reconcileNow(options?: { commandRanAt?: number; deferOutgoing?: boolean }): Promise<LeftBehind>;
}

export interface MountShimOptions {
  vfs: NodeVirtualFileSystem;
  mountPoint: string;
  // Reconcile by itself this often. Only for a daemon whose own sync loop
  // reads the VFS without a request (UPSTREAM_URL).
  pollIntervalMs?: number;
  /** Defer unsolicited disk work until the first peer batch has been placed. */
  initialRestore?: boolean;
  /** The most folders to watch; the system's own limit decides otherwise. */
  watchedFoldersMax?: number;
}

interface ShadowEntry {
  kind: "file" | "dir" | "link";
  // Keep the first fence for this exact stamp, including while still uncertain.
  stamp?: FileStamp & { firstSeenFenceMs: number; settled: boolean; outgoing?: true };
  // Digest of the file's chunks the last time we synced. Used to
  // detect "echo" events: when a disk→VFS write triggers the VFS
  // watcher, the watcher reads the VFS and sees content that
  // already matches the shadow. Skipping in that case prevents the
  // shim from resurrecting a file the user just deleted from disk.
  contentHash?: string;
  // A link's target as the VFS stores it.
  target?: string;
}

type Shadow = Map<string, ShadowEntry>;

/**
 * VFS entries the disk could not take, each with what the disk held before the
 * write. That older version is not an edit: until the disk changes, the VFS
 * entry stands.
 */
type Unwritten = Map<string, { vfs: Entry; disk: Entry | undefined }>;

/** The shared folder: its path, and the same folder with its own links resolved. */
interface Mount {
  path: string;
  real: string;
}

// Open a regular file without following a link in its last component.
const CREATE_NEW =
  fsConstants.O_WRONLY |
  fsConstants.O_CREAT |
  fsConstants.O_EXCL |
  fsConstants.O_NOFOLLOW;
const OVERWRITE = fsConstants.O_WRONLY | fsConstants.O_NOFOLLOW;

/** The store under the VFS, which also gives and takes a file by its chunks. */
const storeOf = (vfs: NodeVirtualFileSystem): SQLiteWorkspaceProvider =>
  vfs.provider as unknown as SQLiteWorkspaceProvider;

export async function mountShim(options: MountShimOptions): Promise<ShimMount> {
  const { vfs, mountPoint } = options;
  const { pollIntervalMs } = options;
  let restoring = options.initialRestore === true;

  // VFS paths and host paths share the same absolute prefix:
  // `${mountPoint}/foo.txt` lives at `${mountPoint}/foo.txt` in the
  // VFS and at `${mountPoint}/foo.txt` on disk. The shim drives
  // everything off the host path; toVfs / toHost are identities,
  // kept as named helpers so the asymmetry shows up if it ever
  // creeps back in.
  await fsMkdir(mountPoint, { recursive: true });
  vfs.mkdirSync(mountPoint, { recursive: true });
  const mount: Mount = { path: mountPoint, real: await fsRealpath(mountPoint) };

  // Reconcile mutex. Both the watch loop and the poll loop mutate
  // disk + shadow; serialising them lets us keep the shadow as the
  // single source of truth for "what we last synced" without
  // racing on map updates.
  let chain: Promise<void> = Promise.resolve();
  const run = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = chain.then(fn, fn);
    chain = next.then(
      () => {},
      () => {},
    );
    return next;
  };

  const shadow: Shadow = new Map();
  const unwritten: Unwritten = new Map();
  const watch = new FolderWatch(mountPoint, options.watchedFoldersMax);

  // Initial materialisation: VFS is the source of truth at boot.
  // Walk it breadth-first and write everything to disk. If the mount
  // point already has content from a previous run we leave it alone —
  // the first reconcile below will treat any extra
  // files as disk-side additions and push them into the VFS. That
  // matches the "computerd is not the only writer" relaxation the shim
  // explicitly takes on.
  await run(() => flushVfsToDisk(vfs, mount, shadow, unwritten));

  // VFS -> disk via the platformatic/dofs watcher. watchAsync
  // returns an AsyncIterable; the iterator's return() method (called
  // implicitly when we break out below, or explicitly in unmount)
  // tears down the underlying interval. The watcher is scoped to the
  // mount point and emits filenames relative to it.
  let stopped = false;
  // watchAsync lives on the provider, not the VFS facade — the dofs
  // SQLiteWorkspaceProvider implements it via revision polling.
  const watcher = vfs.provider.watchAsync(mountPoint, {
    recursive: true,
  }) as AsyncIterable<{
    eventType: "rename" | "change";
    filename: string;
  }> & { return?(): Promise<unknown> };

  const watchLoop = (async () => {
    try {
      for await (const event of watcher) {
        if (stopped) break;
        const vfsPath = joinMount(mountPoint, event.filename);
        // watchAsync emits filename="" for the watched root on some
        // operations; the mount point itself is not materialised
        // beneath itself.
        if (vfsPath === mountPoint) continue;
        try {
          // A link that would replace a VFS folder is settled by the
          // next flush, once a pushed batch has landed whole.
          await run(() =>
            settleOnDisk(vfs, mount, vfsPath, shadow, unwritten, false),
          );
        } catch (error) {
          console.error(`[shim] failed to write an entry to disk: ${errorCode(error)}`);
        }
      }
    } catch (error) {
      if (!stopped) {
        console.error(`[shim] VFS watcher loop failed: ${errorCode(error)}`);
      }
    }
  })();

  // Disk -> VFS. Walks the mount point, diffs against the shadow, applies
  // changes to the VFS. Goes through `run` so it serialises against the VFS
  // watcher loop.
  let unsavedTotal = 0;
  /** The last full check, when it left nothing behind to try again. */
  let whole: { at: number; left: LeftBehind } | undefined;
  const reconcile = async (commandRanAt = Infinity, deferOutgoing = false): Promise<LeftBehind> => {
    const left = await run(async () => {
      if (
        whole !== undefined &&
        unwritten.size === 0 &&
        whole.at > commandRanAt &&
        performance.now() - whole.at < FULL_CHECK_MS &&
        (await watch.unchanged())
      )
        return whole.left;
      whole = undefined;
      const at = performance.now();
      await retryUnwritten(vfs, mount, shadow, unwritten);
      const { left: checked, racy } = await reconcileDiskToVfs(
        vfs,
        mount,
        shadow,
        unwritten,
        watch,
        deferOutgoing,
      );
      if (!racy && checked.unsavedFiles.total + checked.unplacedFiles.total === 0)
        whole = { at, left: checked };
      return checked;
    });
    // Repeated every few seconds; say it once per change.
    const { total } = left.unsavedFiles;
    if (total !== unsavedTotal)
      console.error(`[shim] ${total} entries could not be saved`);
    unsavedTotal = total;
    return left;
  };
  let checking = false;
  const reconcileUnasked = (): void => {
    // A walk may take longer than the timer's step. Walks that queue up would
    // keep a fetch waiting behind all of them.
    if (stopped || restoring || checking) return;
    checking = true;
    void reconcile(0, true)
      .catch((error) => {
        console.error(`[shim] disk reconcile failed: ${errorCode(error)}`);
      })
      .finally(() => {
        checking = false;
        armOutgoing();
      });
  };
  // Outgoing bytes are known, but their post-write stat may already include
  // another writer. Verify once after the existing age floor, outside run(): a
  // large read must not hold incoming files behind it. The shadow identity and
  // current VFS digest guard the commit when another push or save wins meanwhile.
  let verificationTimer: ReturnType<typeof setTimeout> | undefined;
  let verifying: Promise<void> | undefined;
  function armOutgoing(): void {
    if (stopped || restoring || verifying !== undefined || verificationTimer !== undefined)
      return;
    if (![...shadow.values()].some((entry) => entry.stamp?.outgoing === true))
      return;
    verificationTimer = setTimeout(() => {
      verificationTimer = undefined;
      verifying = verifyOutgoing().catch((error) => {
        console.error("[shim] outgoing verification failed: " + errorCode(error));
      }).finally(() => {
        verifying = undefined;
        armOutgoing();
      });
    }, pollIntervalMs ?? 250);
    verificationTimer.unref();
  }
  async function finishRestore(): Promise<void> {
    if (restoring) {
      restoring = false;
      await run(async () => {
        // Observe the proof's own reports even when no peer ever pushed.
        await watch.folder(mountPoint, await fsLstat(mountPoint));
        await proveReports(mountPoint);
      });
    }
    armOutgoing();
  }
  async function verifyOutgoing(): Promise<void> {
    const writeback = new WritebackPass(Date.now());
    for (const [path, entry] of [...shadow]) {
      if (stopped || restoring) break;
      try {
        const stamp = entry.stamp;
        if (stamp?.outgoing !== true) continue;
        stamp.firstSeenFenceMs = Math.min(stamp.firstSeenFenceMs, Date.now());
        if (settledStamp(stamp, Date.now(), stamp.firstSeenFenceMs) === undefined)
          continue;
        const chunks = await run(async () => {
          if (shadow.get(path) !== entry || vfsEntryAt(vfs, path)?.kind !== "file")
            return undefined;
          const current = storeOf(vfs).fileChunksSync(path);
          return digestOf(current) === entry.contentHash ? current : undefined;
        });
        if (chunks === undefined) continue;
        const disk = await diskEntry(path, false, writeback);
        // A prior file may have started this device's fence earlier than this
        // candidate became old enough. Leave it pending for a later pass.
        if (disk?.kind === "file" && disk.stamp !== undefined && sameStamp(stamp, disk.stamp) &&
          disk.fencedAtMs !== undefined &&
          settledStamp(disk.stamp, disk.fencedAtMs, stamp.firstSeenFenceMs) === undefined)
          continue;
        let equal = false;
        if (disk?.kind === "file" && disk.stamp !== undefined &&
          sameStamp(stamp, disk.stamp) && disk.fencedAtMs !== undefined &&
          settledStamp(disk.stamp, disk.fencedAtMs, stamp.firstSeenFenceMs) !== undefined) {
          equal = await diskHolds(path, chunks);
        }
        const after = await diskEntry(path, false);
        await run(async () => {
          if (stopped || shadow.get(path) !== entry ||
            vfsEntryAt(vfs, path)?.kind !== "file" ||
            digestOf(storeOf(vfs).fileChunksSync(path)) !== entry.contentHash)
            return;
          if (equal && disk?.kind === "file" && disk.stamp !== undefined &&
            after?.kind === "file" && after.stamp !== undefined &&
            sameStamp(disk.stamp, after.stamp)) {
            shadow.set(path, { ...entry, stamp: {
              ...disk.stamp, firstSeenFenceMs: stamp.firstSeenFenceMs, settled: true,
            } });
          } else {
            shadow.set(path, { ...entry, stamp: undefined });
            // A real edit or a read failure is handled by the ordinary reader;
            // uncertainty is never silently called a successful verification.
            reconcileUnasked();
          }
        });
      } catch (error) {
        await run(async () => {
          if (shadow.get(path) === entry)
            shadow.set(path, { ...entry, stamp: undefined });
        });
        console.error("[shim] outgoing file verification failed: " + errorCode(error));
      }
    }
  }
  // Read what the folder already holds now, not while the first peer waits.
  reconcileUnasked();
  if (!restoring) void run(() => proveReports(mountPoint));
  const pollTimer =
    pollIntervalMs === undefined
      ? undefined
      : setInterval(reconcileUnasked, pollIntervalMs);
  pollTimer?.unref();
  armOutgoing();

  return {
    async unmount(): Promise<void> {
      if (stopped) return;
      stopped = true;
      clearInterval(pollTimer);
      clearTimeout(verificationTimer);
      watch.close();
      // Best-effort: tell the AsyncIterable we're done so its
      // backing interval clears. The watcher iterator may be parked
      // inside `for await`; calling return() resolves that pending
      // next() with done:true.
      try {
        await watcher.return?.();
      } catch {
        // ignore
      }
      await watchLoop;
      await verifying;
      // Initial reconcile/report proof can still be queued even when the VFS
      // watcher is idle. No disk work may outlive unmount and its folder.
      await chain;
    },
    async flush(): Promise<void> {
      if (stopped) return;
      // Wait for anything the watcher loop has already queued, then
      // walk the VFS once and reconcile every entry against disk.
      // Both steps go through `run` so they serialise with the rest
      // of the chain — a concurrent watcher event can't sneak in a
      // write between our walk and the resolve of `flush()`.
      try {
        await run(() => flushVfsToDisk(vfs, mount, shadow, unwritten));
      } finally {
        await finishRestore();
      }
    },
    async reconcileNow({ commandRanAt, deferOutgoing } = {}): Promise<LeftBehind> {
      if (stopped) return { unsavedFiles: listed([]), unplacedFiles: listed([]) };
      // Join an already-running outgoing read before taking the mutex: its
      // certification must commit, not wait behind the save that needs it.
      // Deferral is pre-apply inspection, not a save confirmation: beforeFetch must never defer.
      if (deferOutgoing !== true) {
        await finishRestore();
        await verifying;
      }
      return await reconcile(commandRanAt, deferOutgoing);
    },
  };
}

// --- what each side holds -------------------------------------------------

type Entry =
  | { kind: "dir"; mtimeMs: number; id?: FolderId }
  | {
      kind: "file";
      size: number;
      mtimeMs: number;
      stamp?: FileStamp;
      fencedAtMs?: number;
    }
  | { kind: "link"; target: string; mtimeMs: number };

/**
 * The VFS entry at `vfsPath`, never followed, or undefined when it is
 * missing or a parent below the mount is not a real folder (a path
 * through a link names the link's target, not this entry).
 */
function vfsEntry(
  vfs: NodeVirtualFileSystem,
  mountPoint: string,
  vfsPath: string,
): Entry | undefined {
  if (vfsParents(vfs, mountPoint, vfsPath) !== "folders") return undefined;
  return vfsEntryAt(vfs, vfsPath);
}

function vfsEntryAt(
  vfs: NodeVirtualFileSystem,
  vfsPath: string,
): Entry | undefined {
  let stat;
  try {
    stat = vfs.lstatSync(vfsPath);
  } catch {
    return undefined;
  }
  const mtimeMs = stat.mtime.getTime();
  if (stat.isSymbolicLink())
    return { kind: "link", target: vfs.readlinkSync(vfsPath), mtimeMs };
  if (stat.isDirectory()) return { kind: "dir", mtimeMs };
  if (stat.isFile()) return { kind: "file", size: stat.size, mtimeMs };
  return undefined;
}

function vfsParents(
  vfs: NodeVirtualFileSystem,
  mountPoint: string,
  vfsPath: string,
): "folders" | "missing" | "blocked" {
  for (const parent of parentsBelow(mountPoint, vfsPath)) {
    const entry = vfsEntryAt(vfs, parent);
    if (entry === undefined) return "missing";
    if (entry.kind !== "dir") return "blocked";
  }
  return "folders";
}

async function diskEntry(
  hostPath: string,
  onOwnDisk = false,
  writeback?: WritebackPass,
  outgoing?: FileStamp,
): Promise<Entry | undefined> {
  let stat;
  try {
    // A turn through Node's thread pool costs five times the look itself. Only a
    // drive that may not answer is worth it.
    stat = onOwnDisk
      ? lstatSync(hostPath, { bigint: true })
      : await fsLstat(hostPath, { bigint: true });
  } catch (error) {
    if (isGone(error)) return undefined;
    throw error;
  }
  if (writeback !== undefined && stat.isFile() &&
    !(outgoing !== undefined && sameStamp(outgoing, stat)) &&
    writeback.at(stat.dev) === undefined) {
    // Keep a fence failure apart from ENOENT on the entry itself. A missing
    // sync executable must not make us delete a file as if it had gone.
    await writeback.fence(hostPath, stat.dev);
    try {
      stat = onOwnDisk
        ? lstatSync(hostPath, { bigint: true })
        : await fsLstat(hostPath, { bigint: true });
    } catch (error) {
      if (isGone(error)) return undefined;
      throw error;
    }
  }
  if (stat.isSymbolicLink()) {
    return {
      kind: "link",
      target: await fsReadlink(hostPath),
      mtimeMs: Number(stat.mtimeNs) / 1_000_000,
    };
  }
  if (stat.isDirectory())
    return {
      kind: "dir",
      mtimeMs: Number(stat.mtimeNs) / 1_000_000,
      id: { dev: Number(stat.dev), ino: Number(stat.ino) },
    };
  if (stat.isFile()) {
    const stamp = fileStamp(stat);
    const fencedAtMs = writeback?.at(stat.dev);
    return {
      kind: "file",
      size: Number(stat.size),
      mtimeMs: Number(stat.mtimeNs) / 1_000_000,
      stamp,
      fencedAtMs,
    };
  }
  return undefined;
}

/** Nothing changed the disk entry between these two looks at it. */
function sameEntry(a: Entry | undefined, b: Entry | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  // A folder's time also changes when something inside it does.
  if (a.kind === "dir") return b.kind === "dir";
  if (a.kind === "file") {
    if (b.kind !== "file" || a.size !== b.size) return false;
    if (a.stamp !== undefined || b.stamp !== undefined)
      return a.stamp !== undefined && b.stamp !== undefined && sameStamp(a.stamp, b.stamp);
    return a.mtimeMs === b.mtimeMs;
  }
  return b.kind === "link" && a.mtimeMs === b.mtimeMs && a.target === b.target;
}

/** Every parent of `hostPath` below the mount is a real folder or missing. */
async function diskParentsAreFolders(
  mountPoint: string,
  hostPath: string,
): Promise<boolean> {
  for (const parent of parentsBelow(mountPoint, hostPath)) {
    const entry = await diskEntry(parent);
    if (entry === undefined) return true;
    if (entry.kind !== "dir") return false;
  }
  return true;
}

// --- VFS -> disk ----------------------------------------------------------

/**
 * Walk the VFS tree and call `syncVfsPathToDisk` for every entry.
 * The shadow makes files that already match disk no-ops. Used at
 * mount and by `ShimMount.flush()` to settle a freshly-applied push
 * batch, so a link that would replace a VFS folder is settled here, and
 * so is a folder the batch deleted. Every entry is tried; the first failure
 * is thrown once the walk ends.
 */
async function flushVfsToDisk(
  vfs: NodeVirtualFileSystem,
  mount: Mount,
  shadow: Shadow,
  unwritten: Unwritten,
): Promise<void> {
  let failure: unknown;
  // What a pushed batch deleted is no longer in the VFS to walk, so the
  // synced entries it dropped go first, each folder before what was in it.
  const synced = [...shadow.keys()].sort((a, b) => a.length - b.length);
  for (const vfsPath of synced) {
    if (!shadow.has(vfsPath) || vfsEntry(vfs, mount.path, vfsPath) !== undefined) continue;
    try {
      await settleOnDisk(vfs, mount, vfsPath, shadow, unwritten, true);
    } catch (error) {
      console.error(`[shim] failed to write an entry to disk: ${errorCode(error)}`);
      failure ??= error;
    }
  }
  const queue: string[] = [mount.path];
  while (queue.length > 0) {
    const current = queue.shift() as string;
    let entries: string[];
    try {
      entries = vfs.readdirSync(current) as string[];
    } catch {
      continue;
    }
    for (const name of entries) {
      const vfsPath = `${current}/${name}`;
      try {
        await settleOnDisk(vfs, mount, vfsPath, shadow, unwritten, true);
      } catch (error) {
        console.error(`[shim] failed to write an entry to disk: ${errorCode(error)}`);
        failure ??= error;
      }
      if (vfsEntryAt(vfs, vfsPath)?.kind === "dir") queue.push(vfsPath);
    }
  }
  if (failure !== undefined) throw failure;
}

/** Bring one VFS entry to disk, and remember it when the disk cannot take it. */
async function settleOnDisk(
  vfs: NodeVirtualFileSystem,
  mount: Mount,
  vfsPath: string,
  shadow: Shadow,
  unwritten: Unwritten,
  settleLinks: boolean,
): Promise<void> {
  const hostPath = toHostPath(mount.path, vfsPath);
  // A path through a link on disk is the link's target, not this entry.
  if (!(await diskParentsAreFolders(mount.path, hostPath))) return;
  const disk = await diskEntry(hostPath);
  const entry = vfsEntry(vfs, mount.path, vfsPath);
  const waiting = unwritten.get(vfsPath);
  // A program wrote or deleted it here since this same entry failed: that is the
  // newer edit, and the next reconcile takes it.
  if (
    waiting !== undefined &&
    sameEntry(entry, waiting.vfs) &&
    !sameEntry(disk, waiting.disk) &&
    (disk !== undefined || shadow.has(vfsPath))
  )
    return;
  try {
    await syncVfsPathToDisk(
      vfs,
      mount,
      vfsPath,
      entry,
      disk,
      shadow,
      settleLinks,
    );
    unwritten.delete(vfsPath);
  } catch (error) {
    // Looked at before the write: a program's edit during it counts as one.
    if (entry !== undefined)
      unwritten.set(vfsPath, {
        vfs: entry,
        disk: error instanceof PartWayError ? error.left : disk,
      });
    throw error;
  }
}

/** Try again what the disk could not take. */
async function retryUnwritten(
  vfs: NodeVirtualFileSystem,
  mount: Mount,
  shadow: Shadow,
  unwritten: Unwritten,
): Promise<void> {
  for (const vfsPath of [...unwritten.keys()]) {
    try {
      await settleOnDisk(vfs, mount, vfsPath, shadow, unwritten, true);
    } catch (error) {
      console.error(`[shim] failed to write an entry to disk: ${errorCode(error)}`);
    }
  }
}

async function syncVfsPathToDisk(
  vfs: NodeVirtualFileSystem,
  mount: Mount,
  vfsPath: string,
  entry: Entry | undefined,
  disk: Entry | undefined,
  shadow: Shadow,
  settleLinks: boolean,
): Promise<void> {
  const mountPoint = mount.path;
  const hostPath = toHostPath(mountPoint, vfsPath);
  const prev = shadow.get(vfsPath);

  if (entry === undefined) {
    // VFS says it's gone. Remove it from disk: a link is unlinked, never
    // followed. The whole subtree goes when the VFS dropped a folder in
    // one rev. What was not synced since is not what the VFS dropped: a
    // program made it, maybe right after it deleted the old one itself.
    if (prev === undefined) return;
    if (disk !== undefined)
      await fsRm(hostPath, { recursive: true, force: true });
    deleteSubtreeFromShadow(shadow, vfsPath);
    return;
  }

  if (entry.kind === "link") {
    if (prev?.kind === "link" && prev.target === entry.target) return;
    if (
      disk?.kind === "link" &&
      diskTarget(mount, vfsPath, disk.target) === entry.target
    ) {
      shadow.set(vfsPath, linkShadow(entry));
      return;
    }
    if (!linkStaysInside(mountPoint, vfsPath, entry.target)) {
      console.warn(
        "[shim] not creating a link: its target leaves the folder",
      );
      return;
    }
    await makeRoom(hostPath, disk, prev);
    await fsSymlink(entry.target, hostPath);
    deleteSubtreeFromShadow(shadow, vfsPath);
    shadow.set(vfsPath, linkShadow(entry));
    return;
  }

  if (disk?.kind === "link") {
    // The VFS holds a folder or file where the disk holds a link. When
    // it holds nothing the link's target lacks, it is a copy an older
    // daemon made by following the link: the link stays. Otherwise the
    // VFS wins and only the link is replaced; its target is untouched.
    if (!settleLinks) return;
    if (keepLink(vfs, mount, vfsPath, disk.target, shadow)) return;
  }

  if (entry.kind === "dir") {
    if (disk?.kind !== "dir") {
      await makeRoom(hostPath, disk, prev);
      await fsMkdir(hostPath, { recursive: true });
    }
    shadow.set(vfsPath, { kind: "dir" });
    return;
  }

  const store = storeOf(vfs);
  // Taken once: a push that replaces the file meanwhile cannot mix into it.
  const chunks = store.fileChunksSync(vfsPath);
  const digest = digestOf(chunks);
  const size = chunks.reduce((total, chunk) => total + chunk.size, 0);
  // Echo guard: if the shadow already records this exact content,
  // the watcher event we're servicing was triggered by our own
  // disk→VFS write a moment ago. Don't touch disk — the user
  // may have deleted or modified the file between then and now,
  // and resurrecting it would lose their change. The disk-poll
  // is responsible for propagating any such disk-side state.
  if (prev?.kind === "file" && prev.contentHash === digest) {
    return;
  }
  if (disk?.kind === "file") {
    // Content-equal short-circuit: if disk already matches, skip
    // the write to avoid bumping mtime and confusing the next
    // disk-poll tick.
    if (!(await diskHolds(hostPath, chunks)))
      await overwriteFile(hostPath, store, chunks, size, disk);
  } else {
    await fsMkdir(posix.dirname(hostPath), { recursive: true });
    await placeNewFile(hostPath, contentsOf(store, chunks), () =>
      makeRoom(hostPath, disk, prev),
    );
  }
  const written = await fsLstat(hostPath, { bigint: true });
  shadow.set(vfsPath, {
    kind: "file",
    // Known outgoing content is not a certified disk stamp: another writer
    // may already have followed us. Incoming work may defer its verification;
    // a final save must still read it, and later writeback must certify it.
    stamp: {
      ...fileStamp(written),
      firstSeenFenceMs: Date.now(),
      settled: false,
      outgoing: true,
    },
    contentHash: digest,
  });
}

/** The file changed between the look at it and the write: a program's edit. */
class ChangedMeanwhileError extends Error {}

/** A write failed after it had begun; `left` is what the disk holds since. */
class PartWayError extends Error {
  constructor(
    readonly left: Entry | undefined,
    cause: unknown,
  ) {
    super("The write failed part way", { cause });
  }
}

/** The disk, or this user's share of it, is full, or the file may not grow. */
const noRoom = new Set<unknown>(["ENOSPC", "EDQUOT", "EFBIG"]);

/**
 * Write `chunks` over the file at `hostPath`, which held what `disk` says. It
 * stays the same file: programs that have it open, its other links, owner, mode
 * and attributes keep. The disk must show room first, so a full one is found
 * before the file is touched. When the write itself still fails, the old bytes
 * go back: each chunk of them is put in the store before it is written over.
 */
async function overwriteFile(
  hostPath: string,
  store: SQLiteWorkspaceProvider,
  chunks: Chunk[],
  length: number,
  disk: Entry & { kind: "file" },
): Promise<void> {
  const file = await fsOpen(hostPath, OVERWRITE);
  let opened: FileId | undefined;
  let old: FileHandle | undefined;
  const kept: { position: number; chunk: StagedChunk }[] = [];
  try {
    const stat = await file.stat();
    opened = stat;
    const { size, blocks } = stat;
    // Room the file already has is reused; holes in it are not room.
    await proveRoom(
      posix.dirname(hostPath),
      length - Math.min(size, blocks * 512),
    );
    old = await openToRead(hostPath);
    const now = await file.stat({ bigint: true });
    if (disk.stamp === undefined || !sameStamp(now, disk.stamp))
      throw new ChangedMeanwhileError();
    try {
      // The new end first: a failure there leaves every old byte in place.
      let position = 0;
      for (const bytes of contentsOf(store, chunks)) {
        const from = Math.max(0, size - position);
        if (from < bytes.byteLength)
          await writeAt(file, bytes.subarray(from), position + from);
        position += bytes.byteLength;
      }
      position = 0;
      for (const bytes of contentsOf(store, chunks)) {
        if (position >= size) break;
        const over = bytes.subarray(0, size - position);
        if (old !== undefined) {
          const before = Buffer.alloc(over.byteLength);
          if ((await readFully(old, before, position)) < before.byteLength)
            throw new ChangedMeanwhileError();
          kept.push({ position, chunk: store.stageChunkSync(before) });
        }
        await writeAt(file, over, position);
        position += bytes.byteLength;
      }
      await file.truncate(length);
    } catch (error) {
      try {
        await file.truncate(size);
        for (const { position, chunk } of kept)
          await writeAt(file, store.chunkSync(chunk.hash), position);
      } catch (failure) {
        // Parts of both versions stay on disk. They are no edit either.
        console.error(`[shim] failed to put a file back: ${errorCode(failure)}`);
      }
      const left = await file.stat({ bigint: true });
      throw new PartWayError(
        { kind: "file", size: Number(left.size), mtimeMs: Number(left.mtimeNs) / 1_000_000, stamp: fileStamp(left) },
        error,
      );
    }
  } catch (error) {
    await file.close().catch(() => undefined);
    throw error;
  } finally {
    await old?.close();
    // The old bytes were only kept to be put back.
    store.dropChunksSync(kept.map(({ chunk }) => chunk));
  }
  try {
    await file.close();
  } catch (error) {
    // A quota or a network disk may say only here that it is full.
    const own = await isStill(hostPath, opened).catch(() => false);
    throw new PartWayError(own ? await diskEntry(hostPath) : undefined, error);
  }
}

/** A file that may be written but not read is written without its old bytes kept. */
async function openToRead(hostPath: string): Promise<FileHandle | undefined> {
  try {
    return await fsOpen(hostPath, READ_NO_FOLLOW);
  } catch {
    return undefined;
  }
}

async function writeAt(
  file: FileHandle,
  bytes: Uint8Array,
  position: number,
): Promise<void> {
  for (let done = 0; done < bytes.byteLength; ) {
    const { bytesWritten } = await file.write(
      bytes,
      done,
      bytes.byteLength - done,
      position + done,
    );
    done += bytesWritten;
  }
}

/** Throw when the disk has no room for `size` more bytes in this folder. */
async function proveRoom(folder: string, size: number): Promise<void> {
  if (size <= 0) return;
  const partial = partialPath(folder);
  try {
    await fsWriteFile(partial, zeros(size), {
      flag: CREATE_NEW,
      mode: 0o600,
    });
  } catch (error) {
    // A folder that takes no new files says nothing about room.
    if (noRoom.has(codeOf(error))) throw error;
  } finally {
    await fsRm(partial, { force: true });
  }
}

/**
 * Put a new file at `hostPath` whole or not at all, once `makeWay` cleared what
 * stands there. It never writes over a file that a program made there meanwhile.
 */
async function placeNewFile(
  hostPath: string,
  bytes: Iterable<Uint8Array>,
  makeWay: () => Promise<void>,
): Promise<void> {
  await makeWay();
  let own: FileId | undefined;
  try {
    const file = await fsOpen(hostPath, CREATE_NEW, 0o666);
    try {
      own = await file.stat();
      await file.writeFile(bytes);
    } finally {
      // A quota or a network disk may say only here that it is full.
      await file.close();
    }
  } catch (error) {
    // Whatever else stands there now was not there when the way was clear.
    throw new PartWayError(own && (await removeOwn(hostPath, own)), error);
  }
}

type FileId = { dev: number; ino: number };

/** Whether a program has not put its own, newer file there meanwhile. */
async function isStill(hostPath: string, own: FileId): Promise<boolean> {
  const there = await fsLstat(hostPath);
  return there.dev === own.dev && there.ino === own.ino;
}

/** Remove the file this daemon made, and return it when that does not work. */
async function removeOwn(
  hostPath: string,
  own: FileId,
): Promise<Entry | undefined> {
  try {
    if (!(await isStill(hostPath, own))) return undefined;
    await fsUnlink(hostPath);
    return undefined;
  } catch (error) {
    if (isGone(error)) return undefined;
    console.error(`[shim] failed to remove a cut-off file: ${errorCode(error)}`);
    return diskEntry(hostPath);
  }
}

/** A file the daemon has not finished; the walk knows this name. */
const partialPath = (folder: string): string =>
  join(folder, `.computerd-${randomUUID()}.partial`);
const PARTIAL_NAME = /^\.computerd-[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\.partial$/;
/** Longer than any write takes; a younger one may be another daemon's. */
const PARTIAL_ABANDONED_MS = 10 * 60_000;

/** Give the folder's watch something to report, so that it can be believed. */
async function proveReports(folder: string): Promise<void> {
  try {
    await proveRoom(folder, 1);
  } catch {
    // Without a report the checks stay whole, as slow as they are.
  }
}

/** Remove a partial file whose daemon died while it wrote. */
async function dropAbandonedPartial(hostPath: string): Promise<void> {
  try {
    const { mtimeMs } = await fsLstat(hostPath);
    if (Date.now() - mtimeMs > PARTIAL_ABANDONED_MS) await fsUnlink(hostPath);
  } catch (error) {
    if (!isGone(error))
      console.error(`[shim] failed to remove a partial file: ${errorCode(error)}`);
  }
}

/**
 * Clear what the disk holds at `hostPath` so the VFS entry can take its
 * place. A link is unlinked. A file or folder goes only when the shadow
 * says it was synced as that kind; one the VFS has never seen stays,
 * and this entry waits.
 */
async function makeRoom(
  hostPath: string,
  disk: Entry | undefined,
  prev: ShadowEntry | undefined,
): Promise<void> {
  if (disk === undefined) return;
  if (disk.kind === "link") {
    await fsUnlink(hostPath);
    return;
  }
  if (prev?.kind !== disk.kind) {
    throw new Error(
      `${hostPath} holds a ${disk.kind} that was never synced; not replacing it`,
    );
  }
  await fsRm(hostPath, { recursive: true, force: true });
}

/**
 * Put back a disk link in place of the VFS entry at `vfsPath` when the
 * VFS entry holds nothing the link's target does not hold (in the VFS),
 * and say whether it did.
 */
function keepLink(
  vfs: NodeVirtualFileSystem,
  mount: Mount,
  vfsPath: string,
  hostTarget: string,
  shadow: Shadow,
): boolean {
  const target = diskTarget(mount, vfsPath, hostTarget);
  if (!linkStaysInside(mount.path, vfsPath, target)) return false;
  let resolved: string;
  try {
    resolved = vfs.realpathSync(posix.resolve(posix.dirname(vfsPath), target));
  } catch {
    return false;
  }
  if (!isWithin(mount.path, resolved) || isWithin(vfsPath, resolved))
    return false;
  if (!covered(vfs, vfsPath, resolved)) return false;
  removeVfsTree(vfs, vfsPath);
  vfs.symlinkSync(target, vfsPath);
  deleteSubtreeFromShadow(shadow, vfsPath);
  const entry = vfsEntryAt(vfs, vfsPath);
  if (entry?.kind === "link") shadow.set(vfsPath, linkShadow(entry));
  return true;
}

/** Everything under `copy` is also at the same place under `original`. */
function covered(
  vfs: NodeVirtualFileSystem,
  copy: string,
  original: string,
): boolean {
  const entry = vfsEntryAt(vfs, copy);
  let real: string;
  try {
    real = vfs.realpathSync(original);
  } catch {
    return false;
  }
  const other = vfsEntryAt(vfs, real);
  if (entry === undefined || other === undefined) return false;
  if (entry.kind === "link")
    return other.kind === "link" && other.target === entry.target;
  if (entry.kind === "file") {
    if (other.kind !== "file" || other.size !== entry.size) return false;
    const store = storeOf(vfs);
    return (
      digestOf(store.fileChunksSync(copy)) ===
      digestOf(store.fileChunksSync(real))
    );
  }
  if (other.kind !== "dir") return false;
  return (vfs.readdirSync(copy) as string[]).every((name) =>
    covered(vfs, `${copy}/${name}`, `${real}/${name}`),
  );
}

// --- disk -> VFS ----------------------------------------------------------

async function reconcileDiskToVfs(
  vfs: NodeVirtualFileSystem,
  mount: Mount,
  shadow: Shadow,
  unwritten: Unwritten,
  watch: FolderWatch,
  deferOutgoing: boolean,
): Promise<{ left: LeftBehind; racy: boolean }> {
  const mountPoint = mount.path;
  let foundChange = false;
  let racy = false;
  const seen = new Set<string>();
  const unsaved: string[] = [];
  // Those of them the file itself is not to blame for.
  const failed: string[] = [];
  // Folders the walk could not read: what the shadow has under them is
  // not known to be gone.
  const unread: string[] = [];
  // The walk may take seconds. A page dirtied AFTER this fence must never
  // become "old" merely because we reach its file late in a long walk.
  const beforeWalkMs = Date.now();
  const root = await fsLstat(mountPoint);
  const writeback = new WritebackPass(beforeWalkMs, {
    path: mountPoint, device: BigInt(root.dev),
  });
  await watch.begin();
  await walkDisk(
    mountPoint,
    mountPoint,
    writeback,
    root,
    watch,
    (vfsPath, error) => {
      unread.push(vfsPath);
      if (!unreadable.has(codeOf(error))) failed.push(`${vfsPath}/`);
    },
    async (hostPath, vfsPath, disk) => {
      seen.add(vfsPath);
      const waiting = unwritten.get(vfsPath);
      if (waiting !== undefined) {
        const same = sameEntry(disk, waiting.disk);
        // The version the VFS file should have replaced, not an edit. An entry
        // of another kind may hold what the VFS has never seen: look at it.
        const replaced = disk.kind === "file" && waiting.vfs.kind === "file";
        if (same && replaced) return;
        if (!same) unwritten.delete(vfsPath);
      }
      const path = disk.kind === "dir" ? `${vfsPath}/` : vfsPath;
      const synced = shadow.get(vfsPath);
      try {
        if (deferOutgoing && disk.kind === "file" && synced?.stamp?.outgoing === true &&
          disk.stamp !== undefined && sameStamp(synced.stamp, disk.stamp)) {
          racy = true;
          return;
        }
        if (!(await reconcileEntry(vfs, mount, shadow, hostPath, vfsPath, disk)))
          unsaved.push(path);
        if (disk.kind === "file" && shadow.get(vfsPath)?.stamp?.settled !== true)
          racy = true;
      } catch (error) {
        // Counted and reported; one entry never stops the others.
        if (synced?.kind === "file")
          shadow.set(vfsPath, { ...synced, stamp: undefined });
        unsaved.push(path);
        if (!(error instanceof UnreadableFileError)) failed.push(path);
      }
      const saved = shadow.get(vfsPath);
      if (
        saved?.kind !== synced?.kind ||
        saved?.contentHash !== synced?.contentHash ||
        saved?.target !== synced?.target
      ) foundChange = true;
    },
    deferOutgoing ? shadow : undefined,
  );
  writeback.assertSucceeded();
  // Without the folder itself there is no snapshot to describe.
  if (unread.includes(mountPoint))
    throw new Error("The shared folder could not be read");

  // Deletions: anything in the shadow that the walk didn't see is
  // gone from disk. Drop it from the VFS too, when the VFS still holds
  // what was synced. Sort by depth so children come before parents —
  // vfs.rmdirSync rejects non-empty directories.
  const removed = [...shadow.keys()].filter(
    (p) => !seen.has(p) && !unread.some((folder) => isWithin(folder, p)),
  );
  removed.sort((a, b) => depth(b) - depth(a));
  watch.end((path) => seen.has(path), foundChange || removed.length > 0);
  for (const vfsPath of removed) {
    const synced = shadow.get(vfsPath);
    shadow.delete(vfsPath);
    if (synced === undefined) continue;
    // It was already gone when the disk could not take the VFS entry.
    const waiting = unwritten.get(vfsPath);
    if (waiting !== undefined && waiting.disk === undefined) continue;
    unwritten.delete(vfsPath);
    const entry = vfsEntry(vfs, mountPoint, vfsPath);
    if (entry?.kind !== synced.kind) continue;
    try {
      if (entry.kind === "dir") {
        vfs.rmdirSync(vfsPath);
      } else {
        vfs.unlinkSync(vfsPath);
      }
    } catch (error) {
      // A folder that still holds something only the VFS has stays.
      if (isGone(error) || codeOf(error) === "ENOTEMPTY") continue;
      // The VFS still holds what is gone from disk: try again next time.
      shadow.set(vfsPath, synced);
      const path = entry.kind === "dir" ? `${vfsPath}/` : vfsPath;
      unsaved.push(path);
      failed.push(path);
    }
  }
  const unplaced: string[] = [];
  for (const vfsPath of unwritten.keys()) {
    const entry = vfsEntry(vfs, mountPoint, vfsPath);
    if (entry === undefined) unwritten.delete(vfsPath);
    else unplaced.push(entry.kind === "dir" ? `${vfsPath}/` : vfsPath);
  }
  const missing = listed([...unsaved, ...unread.map((folder) => `${folder}/`)]);
  const notStored = listed(failed).total;
  return { racy, left: {
    unsavedFiles:
      notStored === 0 ? missing : { ...missing, failed: notStored },
    unplacedFiles: listed(unplaced),
  } };
}

/** The files among `paths` somebody expects to keep: the first by name, and how many. */
function listed(paths: string[]): { paths: string[]; total: number } {
  const expected = paths.filter((path) => !isIgnored(path, DEFAULT_IGNORE)).sort();
  return {
    paths: expected.slice(0, UNSAVED_PATHS_MAX),
    total: expected.length,
  };
}

/** Bring one disk entry into the VFS, and say whether the VFS now holds it. */
async function reconcileEntry(
  vfs: NodeVirtualFileSystem,
  mount: Mount,
  shadow: Shadow,
  hostPath: string,
  vfsPath: string,
  disk: Entry,
): Promise<boolean> {
  const prev = shadow.get(vfsPath);
  if (disk.kind === "dir") {
    if (prev?.kind === "dir") return true;
    if (!vfsMakeRoom(vfs, mount.path, vfsPath, "dir", prev)) return false;
    try {
      vfs.mkdirSync(vfsPath, { recursive: true });
    } catch (error) {
      // Already there after a concurrent create; otherwise it was not made.
      if (vfsEntryAt(vfs, vfsPath)?.kind !== "dir") throw error;
    }
    shadow.set(vfsPath, { kind: "dir" });
    return true;
  }
  if (disk.kind === "link") {
    const target = diskTarget(mount, vfsPath, disk.target);
    if (prev?.kind === "link" && prev.target === target) return true;
    const current = vfsEntry(vfs, mount.path, vfsPath);
    if (current?.kind === "link" && current.target === target) {
      shadow.set(vfsPath, linkShadow(current));
      return true;
    }
    if (!vfsMakeRoom(vfs, mount.path, vfsPath, "link", prev)) return false;
    vfs.symlinkSync(target, vfsPath);
    deleteSubtreeFromShadow(shadow, vfsPath);
    const made = vfsEntryAt(vfs, vfsPath);
    if (made?.kind === "link") shadow.set(vfsPath, linkShadow(made));
    return true;
  }
  // Writeback preceded the look. An old, exact stamp can be reused; a fresh
  // read remains uncertain until a later fenced read of settled bytes.
  if (
    prev?.kind === "file" &&
    prev.stamp !== undefined &&
    prev.stamp.settled &&
    disk.stamp !== undefined &&
    sameStamp(prev.stamp, disk.stamp)
  ) {
    return true;
  }
  let stamp: ShadowEntry["stamp"];
  if (disk.stamp !== undefined && disk.fencedAtMs !== undefined) {
    const firstSeenFenceMs =
      prev?.stamp !== undefined && sameStamp(prev.stamp, disk.stamp)
        ? Math.min(prev.stamp.firstSeenFenceMs, disk.fencedAtMs)
        : disk.fencedAtMs;
    stamp = {
      ...disk.stamp,
      firstSeenFenceMs,
      settled:
        settledStamp(disk.stamp, disk.fencedAtMs, firstSeenFenceMs) !== undefined,
    };
  }
  const store = storeOf(vfs);
  // Verification reads bytes, but unchanged files need no staged blobs or
  // revision. Retain the stamp from BEFORE this read, never one sampled after.
  if (
    prev?.kind === "file" &&
    vfsEntryAt(vfs, vfsPath)?.kind === "file" &&
    prev.contentHash === digestOf(store.fileChunksSync(vfsPath)) &&
    await diskHolds(hostPath, store.fileChunksSync(vfsPath))
  ) {
    shadow.set(vfsPath, {
      ...prev,
      stamp,
    });
    return true;
  }
  let chunks: StagedChunk[];
  try {
    chunks = await stageFile(store, hostPath);
  } catch (error) {
    // Deleted since the walk listed it: there is nothing left to save.
    if (isGone(error)) return true;
    if (unreadable.has(codeOf(error))) throw new UnreadableFileError();
    throw error;
  }
  try {
    const digest = digestOf(chunks);
    if (prev?.kind === "file" && digest === prev.contentHash) {
      // Only certainty changed on disk. A push may have changed/deleted the
      // VFS while this walk yielded; never echo old disk bytes over that edit.
      shadow.set(vfsPath, { ...prev, stamp });
      return true;
    }
    if (!vfsMakeRoom(vfs, mount.path, vfsPath, "file", prev)) return false;
    // Content-equal short-circuit: if the VFS already holds the same
    // bytes (e.g. an editor save that wrote identical content)
    // refresh the shadow without re-writing the VFS, which would
    // otherwise bump vfs_meta.rev and echo back over the watch loop.
    if (
      vfsEntryAt(vfs, vfsPath)?.kind !== "file" ||
      digestOf(store.fileChunksSync(vfsPath)) !== digest
    )
      store.linkChunksSync(vfsPath, chunks);
    shadow.set(vfsPath, {
      kind: "file",
      stamp,
      contentHash: digest,
    });
    return true;
  } finally {
    // What no file took goes again.
    store.dropChunksSync(chunks);
  }
}

/**
 * Make the VFS ready to take a disk entry of `kind` at `vfsPath`, and
 * say whether it is. A VFS entry of another kind goes only when the
 * shadow shows the VFS has not changed it since the last sync; a VFS
 * change wins and the next flush carries it to disk. Parents are made
 * as folders, never written through.
 */
function vfsMakeRoom(
  vfs: NodeVirtualFileSystem,
  mountPoint: string,
  vfsPath: string,
  kind: Entry["kind"],
  prev: ShadowEntry | undefined,
): boolean {
  const parents = vfsParents(vfs, mountPoint, vfsPath);
  if (parents === "blocked") return false;
  if (parents === "missing")
    vfs.mkdirSync(posix.dirname(vfsPath), { recursive: true });
  const current = vfsEntryAt(vfs, vfsPath);
  if (current === undefined || current.kind === kind) {
    // A file is written in place, so a link there must not be followed.
    return !(kind === "file" && current?.kind === "link");
  }
  if (prev === undefined || prev.kind !== current.kind) return false;
  removeVfsTree(vfs, vfsPath);
  return true;
}

async function walkDisk(
  root: string,
  current: string,
  writeback: WritebackPass,
  id: FolderId | undefined,
  watch: FolderWatch,
  skip: (vfsPath: string, error: unknown) => void,
  visit: (hostPath: string, vfsPath: string, entry: Entry) => Promise<void>,
  outgoing?: Shadow,
): Promise<void> {
  let entries: Dirent[];
  if (id !== undefined) await watch.folder(current, id);
  const onOwnDisk = id !== undefined && (await watch.isLocal(current, id.dev));
  try {
    entries = await fsReaddir(current, { withFileTypes: true });
  } catch (error) {
    if (!isGone(error)) skip(toVfsPath(root, current), error);
    return;
  }
  for (const [index, found] of entries.entries()) {
    // Let commands and requests go on during a large folder.
    if (index % 1_000 === 999) await nextTurn();
    const { name } = found;
    const hostPath = join(current, name);
    if (PARTIAL_NAME.test(name)) {
      await dropAbandonedPartial(hostPath);
      continue;
    }
    let entry: Entry | undefined;
    try {
      // A folder may be the mount point of a drive that no longer answers.
      entry = await diskEntry(
        hostPath,
        onOwnDisk && !found.isDirectory(),
        writeback,
        outgoing?.get(toVfsPath(root, hostPath))?.stamp?.outgoing === true
          ? outgoing.get(toVfsPath(root, hostPath))?.stamp
          : undefined,
      );
    } catch (error) {
      writeback.assertSucceeded();
      skip(toVfsPath(root, hostPath), error);
      continue;
    }
    // Sockets, pipes and devices are not synced.
    if (entry === undefined) continue;
    const vfsPath = toVfsPath(root, hostPath);
    await visit(hostPath, vfsPath, entry);
    // Only a real folder is walked into; a link is one entry.
    if (entry.kind === "dir") {
      await walkDisk(root, hostPath, writeback, entry.id, watch, skip, visit, outgoing);
    }
  }
}

// --- links ----------------------------------------------------------------

/**
 * The VFS form of a disk link's target: an absolute target inside the
 * folder becomes relative, so it means the same file wherever the folder
 * is mounted. Anything else is kept as written.
 */
function diskTarget(mount: Mount, vfsPath: string, target: string): string {
  if (!posix.isAbsolute(target)) return target;
  for (const root of [mount.path, mount.real]) {
    if (isWithin(root, target)) {
      const inside = joinMount(mount.path, target.slice(root.length));
      return posix.relative(posix.dirname(vfsPath), inside) || ".";
    }
  }
  return target;
}

/**
 * A relative target that climbs only at its start and stays inside the
 * mount. The parents it starts from are real folders, so it cannot be
 * steered out through another link it names.
 */
function linkStaysInside(
  mountPoint: string,
  vfsPath: string,
  target: string,
): boolean {
  if (target === "" || posix.isAbsolute(target)) return false;
  const parts = target.split("/");
  const climbs = parts.findIndex((part) => part !== "..");
  if (parts.slice(climbs === -1 ? parts.length : climbs).includes(".."))
    return false;
  return isWithin(mountPoint, posix.resolve(posix.dirname(vfsPath), target));
}

/** Remove a VFS entry and everything under it, never following a link. */
function removeVfsTree(vfs: NodeVirtualFileSystem, vfsPath: string): void {
  const entry = vfsEntryAt(vfs, vfsPath);
  if (entry === undefined) return;
  if (entry.kind !== "dir") {
    vfs.unlinkSync(vfsPath);
    return;
  }
  for (const name of vfs.readdirSync(vfsPath) as string[])
    removeVfsTree(vfs, `${vfsPath}/${name}`);
  vfs.rmdirSync(vfsPath);
}

// --- helpers --------------------------------------------------------------

// VFS and host namespaces share the same absolute paths under
// `mountPoint`. The translators are identities on the prefix; they
// strip and re-attach `mountPoint` so the rest of the code can
// stay symmetrical without sprinkling string slicing throughout.
function toHostPath(mountPoint: string, vfsPath: string): string {
  if (vfsPath === mountPoint) return mountPoint;
  const prefix = mountPoint === "/" ? "/" : `${mountPoint}/`;
  const rel = vfsPath.startsWith(prefix)
    ? vfsPath.slice(prefix.length)
    : vfsPath.replace(/^\/+/, "");
  return rel === "" ? mountPoint : join(mountPoint, rel);
}

function toVfsPath(mountPoint: string, hostPath: string): string {
  const rel = hostPath.slice(mountPoint.length).replace(/\\/g, "/");
  if (rel === "" || rel === "/") return mountPoint;
  return rel.startsWith("/") ? `${mountPoint}${rel}` : `${mountPoint}/${rel}`;
}

function joinMount(mountPoint: string, filename: string): string {
  if (filename === "" || filename === "/") return mountPoint;
  return filename.startsWith("/")
    ? `${mountPoint}${filename}`
    : `${mountPoint}/${filename}`;
}

/** `path` is `folder` or below it. */
function isWithin(folder: string, path: string): boolean {
  return (
    path === folder || path.startsWith(folder === "/" ? "/" : `${folder}/`)
  );
}

/** The folders between the mount and `path`, outermost first. */
function parentsBelow(mountPoint: string, path: string): string[] {
  const parents: string[] = [];
  for (
    let parent = posix.dirname(path);
    isWithin(mountPoint, parent) && parent !== mountPoint;
  ) {
    parents.unshift(parent);
    parent = posix.dirname(parent);
  }
  return parents;
}

function isGone(error: unknown): boolean {
  const code = codeOf(error);
  return code === "ENOENT" || code === "ENOTDIR";
}

/** The file itself is why it cannot be read; every other cause is the daemon's. */
class UnreadableFileError extends Error {}

/** Too large for one read, no permission, a bad disk block, or now a link. */
const unreadable = new Set<unknown>([
  "ERR_FS_FILE_TOO_LARGE",
  "EACCES",
  "EPERM",
  "EIO",
  "ELOOP",
]);

const codeOf = (error: unknown): unknown =>
  (error as { code?: unknown } | null)?.code;

/** What went wrong, without the path a Node file error quotes. */
function errorCode(error: unknown): string {
  if (error instanceof PartWayError) return errorCode(error.cause);
  const code = codeOf(error);
  if (typeof code === "string") return code;
  return error instanceof Error ? error.name : "unknown";
}

function linkShadow(entry: { target: string }): ShadowEntry {
  return {
    kind: "link",
    target: entry.target,
  };
}

function depth(path: string): number {
  let count = 0;
  for (let i = 0; i < path.length; i++) if (path.charCodeAt(i) === 47) count++;
  return count;
}

function deleteSubtreeFromShadow(shadow: Shadow, vfsPath: string): void {
  const prefix = vfsPath === "/" ? "/" : `${vfsPath}/`;
  for (const key of [...shadow.keys()]) {
    if (key === vfsPath || key.startsWith(prefix)) shadow.delete(key);
  }
}
