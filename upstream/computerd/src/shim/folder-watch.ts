// Whether anything in the shared folder may have changed since the last full
// check (Botanical local change). The operating system says so, and a check of
// an idle folder then costs nothing.
//
// It only ever saves work: the shim's walk finds what changed. Every doubt
// answers "maybe", and the shim walks as it would without this file. Doubts are:
// a folder on a network drive or another machine's disk, whose changes the
// system does not report here; more folders than this may watch; a system that
// refuses, or never delivered one report; and a change that a walk found and no
// report had named, such as a write through mmap.

import { type FSWatcher, readFileSync, watch } from "node:fs";
import { stat, statfs } from "node:fs/promises";
import { homedir } from "node:os";
import { basename } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";

/** How long a report can be missing before a full check looks by itself. */
export const FULL_CHECK_MS = 60_000;
/** How long a report of a change that a walk already found may still take. */
const REPORT_MS = 2_000;

/** Linux file systems on this machine's own disks: their writers are all local. */
const localLinux = new Set([
  0xef53, // ext2, ext3, ext4
  0x9123683e, // btrfs
  0x58465342, // xfs
  0x01021994, // tmpfs
  0x2fc12fc1, // zfs
  0xf2f52010, // f2fs
  0xca451a4e, // bcachefs
  0x794c7630, // overlayfs
]);

/** A real folder's identity: another folder can take the same path. */
export interface FolderId {
  dev: number;
  ino: number;
}

export class FolderWatch {
  readonly #root: string;
  /** Linux reports one folder per watch; macOS reports the whole tree from its root. */
  readonly #wholeTree = process.platform === "darwin";
  readonly #watched = new Map<string, FolderId & { watcher: FSWatcher }>();
  readonly #local = new Map<number, Promise<boolean>>();
  readonly #mostFolders: number;
  #changed = true;
  /** No report had come when the current walk began, so it should find nothing. */
  #vouched = false;
  #reported = false;
  #refused = false;
  /** When a walk found a change that no report had named yet. */
  #unreported: number | undefined;

  constructor(root: string, mostFolders = folderLimit()) {
    this.#root = root;
    this.#mostFolders = mostFolders;
  }

  /** False when something may have changed since the last `begin`. */
  async unchanged(): Promise<boolean> {
    await this.#deliver();
    if (
      this.#unreported !== undefined &&
      performance.now() - this.#unreported > REPORT_MS
    )
      this.#refuse();
    return !this.#refused && this.#reported && !this.#changed;
  }

  /** A full check starts: only what changes from now on counts. */
  async begin(): Promise<void> {
    this.#vouched = await this.unchanged();
    this.#changed = false;
  }

  /**
   * The walk is about to read this folder. Watching it first leaves no moment in
   * which a change is neither read nor reported.
   */
  async folder(path: string, { dev, ino }: FolderId): Promise<void> {
    if (this.#refused) return;
    if (!(await this.isLocal(path, dev))) {
      this.#refuse();
      return;
    }
    if (this.#wholeTree && path !== this.#root) return;
    const known = this.#watched.get(path);
    if (known?.dev === dev && known.ino === ino) return;
    this.#forget(path);
    if (this.#watched.size >= this.#mostFolders) {
      this.#refuse();
      return;
    }
    try {
      const watcher = watch(
        path,
        { persistent: false, recursive: this.#wholeTree },
        (type, name) => {
          this.#changed = true;
          this.#reported = true;
          this.#unreported = undefined;
          // The folder itself moved or went: what comes to its path is another.
          if (!this.#wholeTree && type === "rename" && name === basename(path))
            this.#forget(path);
        },
      );
      watcher.on("error", () => {
        this.#refuse();
      });
      this.#watched.set(path, { watcher, dev, ino });
      // Between the look at it and this watch the folder may have been replaced.
      const now = await stat(path);
      if (now.ino !== ino || now.dev !== dev) this.#changed = true;
    } catch {
      // Gone again: its parent's report brings the next walk.
      this.#forget(path);
      this.#changed = true;
      if (await exists(path)) this.#refuse();
    }
  }

  /** The walk ended; `folders` says whether it met this path. */
  end(met: (path: string) => boolean, foundChange: boolean): void {
    for (const path of [...this.#watched.keys()])
      if (path !== this.#root && !met(path)) this.#forget(path);
    if (foundChange && this.#vouched && !this.#changed)
      this.#unreported ??= performance.now();
  }

  close(): void {
    this.#refuse();
  }

  /**
   * Take the reports that the system already holds. Linux queues one before the
   * write that caused it returns, so none is left after a turn of the event
   * loop. macOS sends them within a tenth of a second: the next check sees those.
   */
  async #deliver(): Promise<void> {
    await nextTurn();
    await nextTurn();
  }

  /** This device is a disk of this machine: quick to ask, and all its writers are here. */
  isLocal(path: string, dev: number): Promise<boolean> {
    let local = this.#local.get(dev);
    if (local === undefined) {
      local = onThisMachine(path, dev);
      this.#local.set(dev, local);
    }
    return local;
  }

  #forget(path: string): void {
    this.#watched.get(path)?.watcher.close();
    this.#watched.delete(path);
  }

  #refuse(): void {
    this.#refused = true;
    for (const path of [...this.#watched.keys()]) this.#forget(path);
  }
}

async function onThisMachine(path: string, dev: number): Promise<boolean> {
  try {
    if (process.platform === "linux")
      return localLinux.has((await statfs(path)).type);
    // Node does not say what kind of volume this is. The one with the person's
    // own files is the Mac's; any other may be a network drive.
    return process.platform === "darwin" && (await stat(homedir())).dev === dev;
  } catch {
    return false;
  }
}

async function exists(path: string): Promise<boolean> {
  return await stat(path).then(
    () => true,
    () => false,
  );
}

/** Linux shares its watches among all programs of a user; editors need them too. */
function folderLimit(): number {
  if (process.platform !== "linux") return 1;
  try {
    const all = Number(
      readFileSync("/proc/sys/fs/inotify/max_user_watches", "utf8"),
    );
    return Number.isFinite(all) ? Math.floor(all / 4) : 0;
  } catch {
    return 0;
  }
}
