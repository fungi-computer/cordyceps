// The daemon's copy of the Workspace (Botanical local change). Upstream keeps it
// in memory, so a project of 3 GB left no room on a Computer of 4 GB: the kernel
// ended the daemon, and with it the Computer, before anything was saved.

import { closeSync, mkdtempSync, openSync, rmSync } from "node:fs";
import { join } from "node:path";
import { currentRev, Database, gc, initializeSchema } from "@cloudflare/dofs";
import { SQLiteTestStorage } from "@cloudflare/dofs/testing";

/** How often old versions are cleared, and how long one stays at least. */
const CLEAR_EVERY_MS = 10 * 60_000;
const KEEP_MS = 60 * 60_000;

/**
 * An empty store in a file that only this user can open. It is unlinked at once:
 * no path leads to it, and the system frees it when the daemon ends in any way.
 * A Computer's `/tmp` is memory, so `/var/tmp` comes first. Where no folder takes
 * a file, the store is in memory.
 */
export function openStore(folders = [process.env.TMPDIR, "/var/tmp", "/tmp"]): Database {
  for (const folder of folders) {
    if (folder === undefined || folder === "") continue;
    try {
      return openIn(folder);
    } catch (error) {
      console.error(
        `[store] ${folder} takes no file: ${error instanceof Error ? error.message : "unknown"}`,
      );
    }
  }
  return withTables(new Database(new SQLiteTestStorage()));
}

function openIn(parent: string): Database {
  const folder = mkdtempSync(join(parent, "computerd-store-"));
  try {
    const file = join(folder, "store");
    closeSync(openSync(file, "wx", 0o600));
    // Not SQLite's own temporary file: that one keeps finished writes in memory
    // and writes them out during a later read, which then fails on a full disk.
    const db = new Database(new SQLiteTestStorage(file));
    // A file is stored chunk by chunk, so what is taken back of one that did not
    // fit must be able to go back to the disk: only when asked, in small steps
    // (dropStagedChunks). Set before the first table.
    db.run("PRAGMA auto_vacuum = INCREMENTAL");
    // Undoing a write needs no second file, and nothing outlives the daemon.
    db.run("PRAGMA journal_mode = MEMORY");
    db.run("PRAGMA synchronous = OFF");
    db.run("PRAGMA locking_mode = EXCLUSIVE");
    return withTables(db);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

function withTables(db: Database): Database {
  initializeSchema(db, () => Date.now());
  return db;
}

/**
 * Clear versions that no file has any more. A rewritten file keeps its old bytes
 * in the store until then, which would fill the disk.
 */
export function clearOldVersions(db: Database): (now?: number) => void {
  let seen = -1;
  let changedAt = 0;
  return (now = Date.now()) => {
    const rev = currentRev(db);
    if (rev !== seen) {
      seen = rev;
      changedAt = now;
    }
    // Nothing old enough can be left after this.
    if (now - changedAt > KEEP_MS + CLEAR_EVERY_MS) return;
    gc(db, { now: () => now, safetyWindowMs: KEEP_MS });
  };
}

export function clearOldVersionsRegularly(db: Database): void {
  const clear = clearOldVersions(db);
  setInterval(() => {
    try {
      clear();
    } catch (error) {
      console.error(
        `[store] clearing old versions failed: ${error instanceof Error ? error.message : "unknown"}`,
      );
    }
  }, CLEAR_EVERY_MS).unref();
}
