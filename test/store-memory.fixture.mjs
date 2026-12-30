/* global console, process, Buffer */
// Run by computerd-shim.test.mjs in its own process, so that the memory it takes
// is its own: a large save that fails, then the clearing of an old version.
import { randomFillSync } from "node:crypto";
import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

const [, , bundle, folder, size] = process.argv;
const { mountShim, createNodeVirtualFileSystem, clearOldVersions } =
  createRequire(import.meta.url)(bundle);
const MiB = 2 ** 20;

/** New bytes each time, so that no two pieces are stored as one. */
function write(path) {
  const block = Buffer.alloc(MiB);
  const file = openSync(path, "w");
  for (let i = 0; i < Number(size); i++) writeSync(file, randomFillSync(block));
  closeSync(file);
}

const status = (field) =>
  Number(
    new RegExp(`${field}:\\s+(\\d+) kB`).exec(
      readFileSync("/proc/self/status", "utf8"),
    )[1],
  );

/** By how many MiB the peak memory rose while `work` ran. */
async function rise(work) {
  // Linux: the peak starts again from what is held now.
  writeFileSync("/proc/self/clear_refs", "5");
  const before = status("VmRSS");
  await work();
  return Math.round((status("VmHWM") - before) / 1024);
}

const root = join(folder, "workspace");
mkdirSync(root, { recursive: true });
const big = join(root, "rewritten.bin");
write(big);
const { vfs } = await createNodeVirtualFileSystem();
const shim = await mountShim({ vfs, mountPoint: root });
await shim.reconcileNow();
const { db } = vfs.provider;
const pages = () => db.scalar("PRAGMA page_count");
const blobs = () => db.scalar("SELECT COUNT(*) FROM vfs_blobs");

// Room for three quarters of a second file: it fails near its end.
const held = pages();
const pageSize = db.scalar("PRAGMA page_size");
db.run(
  `PRAGMA max_page_count = ${held + Math.ceil((size * MiB * 0.75) / pageSize)}`,
);
const second = join(root, "too-big.bin");
write(second);
let report;
const failedMiB = await rise(async () => {
  report = await shim.reconcileNow();
});
const roomReturned = pages() - held < (16 * MiB) / pageSize;
db.run(`PRAGMA max_page_count = ${held * 8}`);
writeFileSync(second, "small now");
await shim.reconcileNow();

// The old version now lies before the new one. Clear it an hour later.
write(big);
await shim.reconcileNow();
const clear = clearOldVersions(db);
const before = blobs();
const clearedMiB = await rise(() => clear(Date.now() + 65 * 60_000));
await shim.unmount();
console.log(
  JSON.stringify({
    failedMiB,
    clearedMiB,
    failed: report.unsavedFiles.failed,
    roomReturned,
    oldCleared: before - blobs() >= size * 2,
  }),
);
