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
//     Map<path, { kind: "file" | "dir"; size: number; mtimeMs: number }>.
//
//   - VFS -> disk runs off vfs.watchAsync("/", { recursive: true }).
//     On each event we read the VFS, write the host fs, and update
//     the shadow to match what we just wrote.
//
//   - Disk -> VFS runs off a periodic reconcile tick. We walk the
//     host directory, diff it against the shadow, and push any new
//     or changed entries into the VFS. Deletes are inferred from
//     shadow keys that no longer exist on disk.
//
// Loop suppression falls out of the shadow: after writing in either
// direction the shadow matches both sides, so the next tick on the
// opposite side sees no diff and emits nothing.
//
// Links (Botanical local change): a link on disk is a symlink entry in
// the VFS, never the files it points at. Nothing reads, writes or
// deletes through a link: the disk walk uses lstat, a path whose
// parent on either side is not a real folder is left alone, files open
// with O_NOFOLLOW, and a link the VFS creates reaches the disk only
// when its target stays inside the mount. One entry that fails is
// logged and skipped, so the watch loop and the reconcile keep running.

import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import {
  lstat as fsLstat,
  mkdir as fsMkdir,
  readdir as fsReaddir,
  readFile as fsReadFile,
  readlink as fsReadlink,
  realpath as fsRealpath,
  rm as fsRm,
  symlink as fsSymlink,
  unlink as fsUnlink,
  writeFile as fsWriteFile,
} from "node:fs/promises";
import { join, posix } from "node:path";
import type { NodeVirtualFileSystem } from "../fuse/vfs.js";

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
   * files the exec'd process wrote without waiting on the next
   * periodic poll tick.
   *
   * Runs the same disk→VFS reconcile the polling loop runs,
   * serialised through the same internal mutex so a request-time
   * call can't race with the tick. Idempotent on a clean tree.
   */
  reconcileNow(): Promise<void>;
}

export interface MountShimOptions {
  vfs: NodeVirtualFileSystem;
  mountPoint: string;
  // Disk poll cadence. Default 250ms — fast enough for an editor
  // save to surface in the VFS before the next exec command, slow
  // enough that the recursive readdir stays in the noise.
  pollIntervalMs?: number;
}

interface ShadowEntry {
  kind: "file" | "dir" | "link";
  size: number;
  mtimeMs: number;
  // sha1 of the file content the last time we synced. Used to
  // detect "echo" events: when a disk→VFS write triggers the VFS
  // watcher, the watcher reads the VFS and sees content that
  // already matches the shadow. Skipping in that case prevents the
  // shim from resurrecting a file the user just deleted from disk.
  contentHash?: string;
  // A link's target as the VFS stores it.
  target?: string;
}

type Shadow = Map<string, ShadowEntry>;

/** The shared folder: its path, and the same folder with its own links resolved. */
interface Mount {
  path: string;
  real: string;
}

const DEFAULT_POLL_MS = 250;
// Open a regular file without following a link in its last component.
const WRITE_NO_FOLLOW =
  fsConstants.O_WRONLY |
  fsConstants.O_CREAT |
  fsConstants.O_TRUNC |
  fsConstants.O_NOFOLLOW;
const READ_NO_FOLLOW = fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW;

export async function mountShim(options: MountShimOptions): Promise<ShimMount> {
  const { vfs, mountPoint } = options;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_MS;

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

  // Initial materialisation: VFS is the source of truth at boot.
  // Walk it breadth-first and write everything to disk. If the mount
  // point already has content from a previous run we leave it alone —
  // the disk-poll on the first reconcile tick will treat any extra
  // files as disk-side additions and push them into the VFS. That
  // matches the "computerd is not the only writer" relaxation the shim
  // explicitly takes on.
  await run(() => flushVfsToDisk(vfs, mount, shadow));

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
            syncVfsPathToDisk(vfs, mount, vfsPath, shadow, false),
          );
        } catch (error) {
          console.error(`[shim] failed to sync ${vfsPath} to disk:`, error);
        }
      }
    } catch (error) {
      if (!stopped) {
        console.error("[shim] VFS watcher loop failed:", error);
      }
    }
  })();

  // Disk -> VFS via periodic reconcile. Walks the mount point,
  // diffs against the shadow, applies changes to the VFS.
  // Shared by the periodic poll below and the on-demand
  // reconcileNow() hook; both go through `run` so they serialise
  // against the VFS watcher loop.
  const reconcile = (): Promise<void> =>
    run(() => reconcileDiskToVfs(vfs, mount, shadow));
  const pollTimer = setInterval(() => {
    if (stopped) return;
    void reconcile().catch((error) => {
      console.error("[shim] disk reconcile failed:", error);
    });
  }, pollIntervalMs);
  pollTimer.unref?.();

  return {
    async unmount(): Promise<void> {
      if (stopped) return;
      stopped = true;
      clearInterval(pollTimer);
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
    },
    async flush(): Promise<void> {
      if (stopped) return;
      // Wait for anything the watcher loop has already queued, then
      // walk the VFS once and reconcile every entry against disk.
      // Both steps go through `run` so they serialise with the rest
      // of the chain — a concurrent watcher event can't sneak in a
      // write between our walk and the resolve of `flush()`.
      await run(() => flushVfsToDisk(vfs, mount, shadow));
    },
    async reconcileNow(): Promise<void> {
      if (stopped) return;
      await reconcile();
    },
  };
}

// --- what each side holds -------------------------------------------------

type Entry =
  | { kind: "dir"; mtimeMs: number }
  | { kind: "file"; size: number; mtimeMs: number }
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

async function diskEntry(hostPath: string): Promise<Entry | undefined> {
  let stat;
  try {
    stat = await fsLstat(hostPath);
  } catch (error) {
    if (isGone(error)) return undefined;
    throw error;
  }
  if (stat.isSymbolicLink()) {
    return {
      kind: "link",
      target: await fsReadlink(hostPath),
      mtimeMs: stat.mtimeMs,
    };
  }
  if (stat.isDirectory()) return { kind: "dir", mtimeMs: stat.mtimeMs };
  if (stat.isFile())
    return { kind: "file", size: stat.size, mtimeMs: stat.mtimeMs };
  return undefined;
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
): Promise<void> {
  let failure: unknown;
  // What a pushed batch deleted is no longer in the VFS to walk, so the
  // synced entries it dropped go first, each folder before what was in it.
  const synced = [...shadow.keys()].sort((a, b) => a.length - b.length);
  for (const vfsPath of synced) {
    if (!shadow.has(vfsPath) || vfsEntry(vfs, mount.path, vfsPath) !== undefined) continue;
    try {
      await syncVfsPathToDisk(vfs, mount, vfsPath, shadow, true);
    } catch (error) {
      console.error(`[shim] failed to sync ${vfsPath} to disk:`, error);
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
        await syncVfsPathToDisk(vfs, mount, vfsPath, shadow, true);
      } catch (error) {
        console.error(`[shim] failed to sync ${vfsPath} to disk:`, error);
        failure ??= error;
      }
      if (vfsEntryAt(vfs, vfsPath)?.kind === "dir") queue.push(vfsPath);
    }
  }
  if (failure !== undefined) throw failure;
}

async function syncVfsPathToDisk(
  vfs: NodeVirtualFileSystem,
  mount: Mount,
  vfsPath: string,
  shadow: Shadow,
  settleLinks: boolean,
): Promise<void> {
  const mountPoint = mount.path;
  const entry = vfsEntry(vfs, mountPoint, vfsPath);
  const hostPath = toHostPath(mountPoint, vfsPath);
  // A path through a link on disk is the link's target, not this entry.
  if (!(await diskParentsAreFolders(mountPoint, hostPath))) return;
  const disk = await diskEntry(hostPath);
  const prev = shadow.get(vfsPath);

  if (entry === undefined) {
    // VFS says it's gone. Remove it from disk: a link is unlinked, never
    // followed. The whole subtree goes when the VFS dropped a folder in
    // one rev.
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
        `[shim] not creating ${hostPath}: its link target leaves the folder`,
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
    shadow.set(vfsPath, dirShadow(entry.mtimeMs));
    return;
  }

  const bytes = Buffer.from(vfs.readFileSync(vfsPath) as Buffer);
  const digest = hash(bytes);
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
    const current = await readNoFollow(hostPath);
    if (current === undefined || !buffersEqual(current, bytes)) {
      await fsWriteFile(hostPath, bytes, { flag: WRITE_NO_FOLLOW });
    }
  } else {
    await makeRoom(hostPath, disk, prev);
    await fsMkdir(posix.dirname(hostPath), { recursive: true });
    await fsWriteFile(hostPath, bytes, { flag: WRITE_NO_FOLLOW });
  }
  const after = await fsLstat(hostPath);
  shadow.set(vfsPath, {
    kind: "file",
    size: bytes.byteLength,
    mtimeMs: after.mtimeMs,
    contentHash: digest,
  });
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
    return buffersEqual(
      Buffer.from(vfs.readFileSync(copy) as Buffer),
      Buffer.from(vfs.readFileSync(real) as Buffer),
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
): Promise<void> {
  const mountPoint = mount.path;
  const seen = new Set<string>();
  // Folders the walk could not read: what the shadow has under them is
  // not known to be gone.
  const unread: string[] = [];
  await walkDisk(
    mountPoint,
    mountPoint,
    unread,
    async (hostPath, vfsPath, disk) => {
      seen.add(vfsPath);
      try {
        await reconcileEntry(vfs, mount, shadow, hostPath, vfsPath, disk);
      } catch (error) {
        console.error(`[shim] failed to sync ${vfsPath} into VFS:`, error);
      }
    },
  );

  // Deletions: anything in the shadow that the walk didn't see is
  // gone from disk. Drop it from the VFS too, when the VFS still holds
  // what was synced. Sort by depth so children come before parents —
  // vfs.rmdirSync rejects non-empty directories.
  const removed = [...shadow.keys()].filter(
    (p) => !seen.has(p) && !unread.some((folder) => isWithin(folder, p)),
  );
  removed.sort((a, b) => depth(b) - depth(a));
  for (const vfsPath of removed) {
    const synced = shadow.get(vfsPath);
    shadow.delete(vfsPath);
    if (synced === undefined) continue;
    const entry = vfsEntry(vfs, mountPoint, vfsPath);
    if (entry?.kind !== synced.kind) continue;
    try {
      if (entry.kind === "dir") {
        vfs.rmdirSync(vfsPath);
      } else {
        vfs.unlinkSync(vfsPath);
      }
    } catch {
      // ignore — most often a race with a concurrent VFS write
      // that already removed the entry, or a non-empty dir that
      // will get cleaned up on the next pass.
    }
  }
}

async function reconcileEntry(
  vfs: NodeVirtualFileSystem,
  mount: Mount,
  shadow: Shadow,
  hostPath: string,
  vfsPath: string,
  disk: Entry,
): Promise<void> {
  const prev = shadow.get(vfsPath);
  if (disk.kind === "dir") {
    if (prev?.kind === "dir") return;
    if (!vfsMakeRoom(vfs, mount.path, vfsPath, "dir", prev)) return;
    try {
      vfs.mkdirSync(vfsPath, { recursive: true });
    } catch {
      // ignore — typically EEXIST after a concurrent create
    }
    shadow.set(vfsPath, dirShadow(disk.mtimeMs));
    return;
  }
  if (disk.kind === "link") {
    const target = diskTarget(mount, vfsPath, disk.target);
    if (prev?.kind === "link" && prev.target === target) return;
    const current = vfsEntry(vfs, mount.path, vfsPath);
    if (current?.kind === "link" && current.target === target) {
      shadow.set(vfsPath, linkShadow(current));
      return;
    }
    if (!vfsMakeRoom(vfs, mount.path, vfsPath, "link", prev)) return;
    vfs.symlinkSync(target, vfsPath);
    deleteSubtreeFromShadow(shadow, vfsPath);
    const made = vfsEntryAt(vfs, vfsPath);
    if (made?.kind === "link") shadow.set(vfsPath, linkShadow(made));
    return;
  }
  // File. Skip if the shadow says we already have this exact
  // (size, mtime) — that's our "did anything change?" check.
  if (
    prev?.kind === "file" &&
    prev.size === disk.size &&
    prev.mtimeMs === disk.mtimeMs
  ) {
    return;
  }
  const bytes = await readNoFollow(hostPath);
  if (bytes === undefined) return;
  if (!vfsMakeRoom(vfs, mount.path, vfsPath, "file", prev)) return;
  // Content-equal short-circuit: if the VFS already holds the same
  // bytes (e.g. an editor save that wrote identical content)
  // refresh the shadow without re-writing the VFS, which would
  // otherwise bump vfs_meta.rev and echo back over the watch loop.
  const current = vfsEntryAt(vfs, vfsPath);
  const vfsBytes =
    current?.kind === "file" ? safeVfsRead(vfs, vfsPath) : undefined;
  if (vfsBytes === undefined || !buffersEqual(vfsBytes, bytes)) {
    vfs.writeFileSync(vfsPath, bytes);
  }
  shadow.set(vfsPath, {
    kind: "file",
    size: disk.size,
    mtimeMs: disk.mtimeMs,
    contentHash: hash(bytes),
  });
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
  unread: string[],
  visit: (hostPath: string, vfsPath: string, entry: Entry) => Promise<void>,
): Promise<void> {
  let entries: string[];
  try {
    entries = await fsReaddir(current);
  } catch (error) {
    if (!isGone(error)) unread.push(toVfsPath(root, current));
    return;
  }
  for (const name of entries) {
    const hostPath = join(current, name);
    let entry: Entry | undefined;
    try {
      entry = await diskEntry(hostPath);
    } catch {
      unread.push(toVfsPath(root, hostPath));
      continue;
    }
    // Sockets, pipes and devices are not synced.
    if (entry === undefined) continue;
    const vfsPath = toVfsPath(root, hostPath);
    await visit(hostPath, vfsPath, entry);
    // Only a real folder is walked into; a link is one entry.
    if (entry.kind === "dir") {
      await walkDisk(root, hostPath, unread, visit);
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
  const code = (error as { code?: unknown } | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

function dirShadow(mtimeMs: number): ShadowEntry {
  return { kind: "dir", size: 0, mtimeMs };
}

function linkShadow(entry: { target: string; mtimeMs: number }): ShadowEntry {
  return {
    kind: "link",
    size: 0,
    mtimeMs: entry.mtimeMs,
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

function safeVfsRead(
  vfs: NodeVirtualFileSystem,
  path: string,
): Buffer | undefined {
  try {
    return Buffer.from(vfs.readFileSync(path) as Buffer);
  } catch {
    return undefined;
  }
}

async function readNoFollow(hostPath: string): Promise<Buffer | undefined> {
  try {
    return await fsReadFile(hostPath, { flag: READ_NO_FOLLOW });
  } catch {
    return undefined;
  }
}

function buffersEqual(a: Buffer, b: Buffer): boolean {
  if (a.byteLength !== b.byteLength) return false;
  // For small files just compare directly; for large ones hashing
  // avoids touching every byte twice (once for compare, once for
  // write). Threshold is conservative.
  if (a.byteLength < 64 * 1024) return a.equals(b);
  return hash(a) === hash(b);
}

function hash(buf: Buffer): string {
  return createHash("sha1").update(buf).digest("hex");
}
