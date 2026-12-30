/* global console, process, setTimeout */
// Saves, saves again, restores and writes over one large file with the real
// shim, in a process of its own, and prints how far its memory rose. Arguments:
// the bundle of the daemon, a folder to use, and the size in MiB.
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { closeSync, openSync, rmSync, writeSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

const [, , bundle, folder, mib] = process.argv;
const computer = createRequire(import.meta.url)(bundle);
const root = join(folder, "attached");
const file = join(root, "large.bin");
const block = Buffer.alloc(1024 * 1024);
const rest = () => new Promise((resolve) => setTimeout(resolve, 500));

/** Write over one byte, so that only the file's times and content change. */
function touch(value) {
  const open = openSync(file, "r+");
  writeSync(open, Buffer.from([value]), 0, 1, 5);
  closeSync(open);
}

const { vfs } = await computer.createNodeVirtualFileSystem();
let shim = await computer.mountShim({ vfs, mountPoint: root });
const open = openSync(file, "w");
for (let index = 0; index < Number(mib); index++) {
  // Every block its own, or the store keeps one and nothing is large.
  block.writeUInt32LE(index + 1, 0);
  for (let at = 0; at < block.length; at += 512 * 1024)
    block.writeUInt32LE(index + 1, at);
  writeSync(open, block);
}
closeSync(open);
await rest();
const before = process.resourceUsage().maxRSS;

const digest = () => {
  const hash = createHash("sha256");
  const size = vfs.statSync(file).size;
  for (let at = 0; at < size; at += 512 * 1024)
    hash.update(vfs.readRangeSync(file, at, 512 * 1024));
  return hash.digest("hex");
};
const saved = async () => {
  const left = await shim.reconcileNow();
  if (left.unsavedFiles.total !== 0) throw new Error("not saved");
  // The watcher hears of the save a moment later and checks the disk.
  await rest();
  await shim.flush();
  return digest();
};
const first = await saved();
touch(0);
const again = await saved();
touch(7);
const changed = await saved();

// A wake: the folder is empty and the file is written from the store.
await shim.unmount();
rmSync(root, { recursive: true });
shim = await computer.mountShim({ vfs, mountPoint: root });
await shim.flush();
// Another start over a folder that already holds it, then over one that differs.
await shim.unmount();
shim = await computer.mountShim({ vfs, mountPoint: root });
// Its first look at the folder ends before the file changes under it.
await shim.reconcileNow();
await shim.unmount();
touch(9);
shim = await computer.mountShim({ vfs, mountPoint: root });
const restored = await saved();
await shim.unmount();

console.log(
  JSON.stringify({
    grownMiB: Math.round((process.resourceUsage().maxRSS - before) / 1024),
    sameContent: first === again,
    changedContent: changed !== first,
    restored: restored === changed,
  }),
);
