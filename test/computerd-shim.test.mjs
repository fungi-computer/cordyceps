/* global setTimeout */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { URL } from "node:url";

// The vendored sources resolve their siblings the way scripts/build.mjs does.
const upstream = (path) => new URL(`../upstream/${path}`, import.meta.url).href;
const siblings = new Map([
  ["@cloudflare/dofs/testing", "dofs/src/testing.ts"],
  ["@cloudflare/dofs", "dofs/src/index.ts"],
  ["@cloudflare/computer-rpc/client", "rpc/src/client.ts"],
  ["@cloudflare/computer-rpc/server", "rpc/src/server.ts"],
  ["@cloudflare/computer-rpc/driver", "rpc/src/sync-driver.ts"],
  ["@cloudflare/computer-rpc", "rpc/src/index.ts"],
]);
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    const sibling = siblings.get(specifier);
    return sibling === undefined
      ? nextResolve(specifier, context)
      : { url: upstream(sibling), shortCircuit: true };
  },
});
const { mountShim } = await import("../upstream/computerd/src/shim/shim.ts");
const { createNodeVirtualFileSystem } =
  await import("../upstream/computerd/src/fuse/vfs.ts");
const { createSyncServer } = await import("../upstream/rpc/src/server.ts");
const { pullOnce, pushOnce } =
  await import("../upstream/rpc/src/sync-driver.ts");
const { Database, initializeSchema, SQLiteWorkspaceProvider } =
  await import("../upstream/dofs/src/index.ts");
const { rm: removeEntry } = await import("../upstream/dofs/src/fs/rm.ts");
const { SQLiteTestStorage } = await import("../upstream/dofs/src/testing.ts");
hooks.deregister();

const text = (path) => readFile(path, "utf8");
const isLink = async (path) => (await lstat(path)).isSymbolicLink();

/** A Computer's own store, with nothing in it. */
function emptyComputer() {
  const db = new Database(new SQLiteTestStorage());
  initializeSchema(db, () => Date.now());
  return {
    db,
    fs: new SQLiteWorkspaceProvider(db),
    /** Delete a folder the way the Computer does: one revision. */
    remove: (path) => {
      removeEntry(db, path, { recursive: true });
    },
  };
}

/** One attached folder served by the real shim, synced as the Computer does. */
async function attach(t, root, computer = emptyComputer()) {
  const { vfs, db } = await createNodeVirtualFileSystem();
  // Only the explicit settles below read the disk, so no step waits on a tick.
  const shim = await mountShim({
    vfs,
    mountPoint: root,
    pollIntervalMs: 60_000,
  });
  t.after(() => shim.unmount());
  const rpc = createSyncServer(db, {
    afterApply: () => shim.flush(),
    beforeFetch: () => shim.reconcileNow(),
  });
  return {
    ...computer,
    computer,
    vfs,
    shim,
    pull: () => pullOnce(computer.db, rpc),
    push: () => pushOnce(computer.db, rpc),
  };
}

/** `attached/` is shared. `outside/` sits beside it and must never change. */
async function fixture(t) {
  const work = await mkdtemp(join(tmpdir(), "computerd-shim-"));
  t.after(() => rm(work, { recursive: true, force: true }));
  const root = join(work, "attached");
  const outside = join(work, "outside");
  await mkdir(join(root, "important/sub"), { recursive: true });
  await writeFile(join(root, "important/keep.txt"), "keep\n");
  await writeFile(join(root, "important/sub/deep.txt"), "deep\n");
  await mkdir(join(root, "cloned"));
  await writeFile(join(root, "cloned/README"), "hi\n");
  await symlink("../important", join(root, "cloned/docs"));
  await mkdir(outside);
  await writeFile(join(outside, "private.txt"), "private\n");
  return { root, outside };
}

async function importantIsWhole(root) {
  assert.equal(await text(join(root, "important/keep.txt")), "keep\n");
  assert.equal(await text(join(root, "important/sub/deep.txt")), "deep\n");
}

async function until(label, check) {
  const deadline = Date.now() + 10_000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

test("deleting a folder keeps what a link inside it points to", async (t) => {
  const { root } = await fixture(t);
  const side = await attach(t, root);
  await side.pull();
  assert.equal(
    side.fs.lstatSync(`${root}/cloned/docs`).isSymbolicLink(),
    true,
    "the Computer holds the link, not a copy of its target",
  );
  side.remove(`${root}/cloned`);
  await side.push();
  assert.equal(existsSync(join(root, "cloned")), false);
  await importantIsWhole(root);
  await side.pull();
  assert.equal(side.fs.existsSync(`${root}/important/keep.txt`), true);
});

test("an older Computer's child-first delete keeps what the link points to", async (t) => {
  const { root } = await fixture(t);
  const side = await attach(t, root);
  // What an older daemon's walk through the link left in both stores.
  for (const path of ["keep.txt", "sub/deep.txt"])
    side.fs.mkdirSync(`${root}/cloned/docs/${path}`.replace(/\/[^/]+$/u, ""), {
      recursive: true,
    });
  side.fs.writeFileSync(`${root}/cloned/docs/keep.txt`, "keep\n");
  side.fs.writeFileSync(`${root}/cloned/docs/sub/deep.txt`, "deep\n");
  side.fs.unlinkSync(`${root}/cloned/docs/keep.txt`);
  side.fs.unlinkSync(`${root}/cloned/docs/sub/deep.txt`);
  side.fs.rmdirSync(`${root}/cloned/docs/sub`);
  side.fs.rmdirSync(`${root}/cloned/docs`);
  side.fs.rmdirSync(`${root}/cloned`);
  await side.push();
  await importantIsWhole(root);
});

test("a link out of the folder is never read, written or emptied, and the folder keeps syncing", async (t) => {
  const { root, outside } = await fixture(t);
  await symlink(outside, join(root, "cloned/away"));
  await symlink(join(outside, "private.txt"), join(root, "cloned/secret.txt"));
  await symlink("away", join(root, "cloned/loop"));
  await symlink("loop2", join(root, "loop2"));
  const side = await attach(t, root);
  await side.pull();
  assert.equal(side.fs.existsSync(`${root}/cloned/away/private.txt`), false);
  assert.equal(side.fs.existsSync(`${root}/cloned/secret.txt`), false);

  // A write aimed at the far side of the link never lands there.
  side.vfs.unlinkSync(`${root}/cloned/away`);
  side.vfs.mkdirSync(`${root}/cloned/away`);
  side.vfs.writeFileSync(`${root}/cloned/away/private.txt`, "overwritten\n");
  await side.shim.flush();
  assert.equal(await text(join(outside, "private.txt")), "private\n");

  // The watch loop, not a flush, carries this one: it must still be alive.
  side.vfs.writeFileSync(`${root}/after.txt`, "still syncing\n");
  await until("the watch loop to write after.txt", () =>
    existsSync(join(root, "after.txt")),
  );
  await side.pull();
  side.remove(`${root}/cloned`);
  await side.push();
  assert.equal(existsSync(join(root, "cloned")), false);
  assert.equal(await text(join(outside, "private.txt")), "private\n");
});

test("one entry that cannot be written does not stop the watch loop", async (t) => {
  const { root } = await fixture(t);
  const side = await attach(t, root);
  // A folder nobody has synced is where the Computer now has a file.
  await mkdir(join(root, "taken"));
  await writeFile(join(root, "taken/mine.txt"), "mine\n");
  side.vfs.writeFileSync(`${root}/taken`, "theirs\n");
  side.vfs.writeFileSync(`${root}/after.txt`, "still syncing\n");
  await until("the watch loop to write after.txt", () =>
    existsSync(join(root, "after.txt")),
  );
  assert.equal(await text(join(root, "taken/mine.txt")), "mine\n");
});

test("renaming, moving and deleting a link touch only the link", async (t) => {
  const { root } = await fixture(t);
  const side = await attach(t, root);
  await side.pull();
  side.fs.renameSync(`${root}/cloned/docs`, `${root}/cloned/guide`);
  await side.push();
  assert.equal(await readlink(join(root, "cloned/guide")), "../important");
  assert.equal(existsSync(join(root, "cloned/docs")), false);
  await importantIsWhole(root);

  side.fs.renameSync(`${root}/cloned`, `${root}/renamed`);
  await side.push();
  assert.equal(await isLink(join(root, "renamed/guide")), true);
  assert.equal(existsSync(join(root, "cloned")), false);
  await importantIsWhole(root);

  side.fs.unlinkSync(`${root}/renamed/guide`);
  await side.push();
  assert.equal(existsSync(join(root, "renamed/guide")), false);
  await importantIsWhole(root);
});

test("a folder that became a link keeps the target when the deletes replay", async (t) => {
  const { root } = await fixture(t);
  await rm(join(root, "cloned/docs"));
  await mkdir(join(root, "cloned/docs"));
  await writeFile(join(root, "cloned/docs/keep.txt"), "old copy\n");
  const first = await attach(t, root);
  await first.pull();
  await rm(join(root, "cloned/docs"), { recursive: true });
  await symlink("../important", join(root, "cloned/docs"));
  await first.pull();
  assert.equal(
    first.fs.lstatSync(`${root}/cloned/docs`).isSymbolicLink(),
    true,
  );
  await first.shim.unmount();
  // A restarted daemon holds only the folder, so every delete is sent again.
  const again = await attach(t, root, first.computer);
  await pushEverything(again);
  await importantIsWhole(root);
  assert.equal(await isLink(join(root, "cloned/docs")), true);
});

test("a Computer that still holds a copy of the link's target gets the link back", async (t) => {
  const { root } = await fixture(t);
  const side = await attach(t, root);
  // The shim has read the folder once, as its first poll does after mount.
  await side.shim.reconcileNow();
  side.fs.mkdirSync(`${root}/cloned/docs/sub`, { recursive: true });
  side.fs.writeFileSync(`${root}/cloned/docs/keep.txt`, "keep\n");
  side.fs.writeFileSync(`${root}/cloned/docs/sub/deep.txt`, "deep\n");
  await side.push();
  assert.equal(await isLink(join(root, "cloned/docs")), true);
  await importantIsWhole(root);
  await side.pull();
  assert.equal(side.fs.lstatSync(`${root}/cloned/docs`).isSymbolicLink(), true);
});

test("a copy the Computer changed replaces the link, not the target", async (t) => {
  const { root } = await fixture(t);
  const side = await attach(t, root);
  side.fs.mkdirSync(`${root}/cloned/docs`, { recursive: true });
  side.fs.writeFileSync(`${root}/cloned/docs/keep.txt`, "edited\n");
  await side.push();
  assert.equal(await isLink(join(root, "cloned/docs")), false);
  assert.equal(await text(join(root, "cloned/docs/keep.txt")), "edited\n");
  await importantIsWhole(root);
});

test("a link made on the Computer reaches the folder only when it stays inside", async (t) => {
  const { root, outside } = await fixture(t);
  const side = await attach(t, root);
  await side.pull();
  side.fs.symlinkSync("important", `${root}/inside`);
  side.fs.symlinkSync(outside, `${root}/absolute`);
  side.fs.symlinkSync("../outside", `${root}/above`);
  side.fs.symlinkSync("cloned/docs/../../../outside", `${root}/through`);
  await side.push();
  assert.equal(await readlink(join(root, "inside")), "important");
  for (const name of ["absolute", "above", "through"])
    await assert.rejects(lstat(join(root, name)), { code: "ENOENT" });
});

test("an absolute link inside the folder reaches the Computer as a relative one", async (t) => {
  const { root } = await fixture(t);
  await symlink(join(root, "important/keep.txt"), join(root, "cloned/keep"));
  const side = await attach(t, root);
  await side.pull();
  assert.equal(
    side.fs.readlinkSync(`${root}/cloned/keep`),
    "../important/keep.txt",
  );
});

test("a link that turns into a file or folder on disk reaches the Computer", async (t) => {
  const { root } = await fixture(t);
  await symlink("important/keep.txt", join(root, "note.txt"));
  const side = await attach(t, root);
  await side.pull();
  await rm(join(root, "note.txt"));
  await writeFile(join(root, "note.txt"), "my own\n");
  await rm(join(root, "cloned/docs"));
  await mkdir(join(root, "cloned/docs"));
  await writeFile(join(root, "cloned/docs/new.txt"), "new\n");
  await rename(join(root, "cloned/README"), join(root, "cloned/READ"));
  await side.pull();
  assert.equal(String(side.fs.readFileSync(`${root}/note.txt`)), "my own\n");
  assert.equal(
    String(side.fs.readFileSync(`${root}/cloned/docs/new.txt`)),
    "new\n",
  );
  assert.equal(
    String(side.fs.readFileSync(`${root}/important/keep.txt`)),
    "keep\n",
  );
  await importantIsWhole(root);
});

/** Offer the whole store again, as the Computer does for a fresh daemon. */
async function pushEverything(side) {
  await side.push();
  await side.pull();
  await side.push();
}
