/* global setTimeout */
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { once } from "node:events";
import { ReadableStream } from "node:stream/web";
import { newWebSocketRpcSession } from "@fungi.computer/capnweb";
import { WebSocket, WebSocketServer } from "ws";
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
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, URL } from "node:url";
import { bundleComputerd } from "../scripts/bundle.mjs";

// Match the shipped daemon's one CommonJS graph: loading computerd through
// tsx and DOFS through ESM creates separate module-local write buffer caches.
const packageRoot = fileURLToPath(new URL("..", import.meta.url));
const buildRoot = join(packageRoot, ".botanical");
await mkdir(buildRoot, { recursive: true });
const fixtureDirectory = await mkdtemp(join(buildRoot, "snapshot-fixture-"));
after(() => rm(fixtureDirectory, { recursive: true, force: true }));
const fixturePath = join(fixtureDirectory, "snapshot.cjs");
await bundleComputerd({
  stdin: {
    contents: `
      export { mountShim } from "./upstream/computerd/src/shim/shim.ts";
      export { makeFUSEOps } from "./upstream/computerd/src/fuse/driver.ts";
      export { createNodeVirtualFileSystem } from "./upstream/computerd/src/fuse/vfs.ts";
      export { createSyncServer, acceptWebSocketSession } from "@cloudflare/computer-rpc/server";
      export { pullOnce, pushOnce } from "@cloudflare/computer-rpc/driver";
      export { Database, initializeSchema, SQLiteWorkspaceProvider } from "@cloudflare/dofs";
      export { SQLiteTestStorage } from "@cloudflare/dofs/testing";
      export { rm as removeEntry } from "./upstream/dofs/src/fs/rm.ts";
      export { listWriteBuffers } from "./upstream/dofs/src/fs/writeBuffer.ts";
    `,
    resolveDir: packageRoot,
    sourcefile: "snapshot-fixture.ts",
    loader: "ts",
  },
  outfile: fixturePath,
});
const {
  mountShim,
  makeFUSEOps,
  createNodeVirtualFileSystem,
  createSyncServer,
  acceptWebSocketSession,
  pullOnce,
  pushOnce,
  Database,
  initializeSchema,
  SQLiteWorkspaceProvider,
  removeEntry,
  SQLiteTestStorage,
  listWriteBuffers,
} = createRequire(import.meta.url)(fixturePath);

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

// The same FUSE writer and sync server as the Computer image, without a mount
// or a VM. The two sides have separate real SQLite stores.
function fuseOperation(ops, method, ...args) {
  return new Promise((resolve, reject) => {
    ops[method](...args, (status, value) => {
      if (status < 0)
        reject(new Error(`${method} failed with errno ${status}`));
      else resolve(value ?? status);
    });
  });
}

for (const existing of [false, true]) {
  test(`a saved ${existing ? "existing" : "new"} file releases its buffer after a failed close`, async () => {
    const { vfs, db } = await createNodeVirtualFileSystem();
    vfs.mkdirSync("/workspace");
    if (existing) vfs.writeFileSync("/workspace/draft", "old");
    const ops = makeFUSEOps(vfs, "/workspace");
    const handle = existing
      ? await fuseOperation(ops, "open", "/draft", 2)
      : await fuseOperation(ops, "create", "/draft", 0o644);
    const bytes = Buffer.from("new");
    await fuseOperation(ops, "write", "/draft", handle, bytes, bytes.length, 0);
    db.run(
      `CREATE TRIGGER refuse_save BEFORE ${existing ? "UPDATE" : "INSERT"} ON vfs_nodes BEGIN SELECT RAISE(FAIL, 'fixture storage is full'); END`,
    );
    await assert.rejects(
      fuseOperation(ops, "release", "/draft", handle),
      /release failed/,
    );
    assert.equal(listWriteBuffers(db).length, 1);
    db.run("DROP TRIGGER refuse_save");
    const saved = emptyComputer();
    await pullOnce(saved.db, createSyncServer(db), undefined, {
      flushOpenFiles: true,
    });
    assert.equal(saved.fs.readFileSync("/workspace/draft", "utf8"), "new");
    assert.equal(listWriteBuffers(db).length, 0);
  });

  test(`save before Restart includes an open ${existing ? "existing" : "new"} file and leaves its handle writable`, async () => {
    const { vfs, db } = await createNodeVirtualFileSystem();
    vfs.mkdirSync("/workspace");
    if (existing) vfs.writeFileSync("/workspace/draft", "old");
    const ops = makeFUSEOps(vfs, "/workspace");
    const handle = existing
      ? await fuseOperation(ops, "open", "/draft", 2)
      : await fuseOperation(ops, "create", "/draft", 0o644);
    const first = Buffer.from("new");
    assert.equal(
      await fuseOperation(
        ops,
        "write",
        "/draft",
        handle,
        first,
        first.length,
        0,
      ),
      first.length,
    );
    const saved = emptyComputer();
    const rpc = createSyncServer(db);
    await pullOnce(saved.db, rpc, undefined, { flushOpenFiles: true });
    assert.equal(saved.fs.readFileSync("/workspace/draft", "utf8"), "new");
    const next = Buffer.from("later");
    assert.equal(
      await fuseOperation(ops, "write", "/draft", handle, next, next.length, 0),
      next.length,
    );
    await pullOnce(saved.db, rpc, undefined, { flushOpenFiles: true });
    assert.equal(saved.fs.readFileSync("/workspace/draft", "utf8"), "later");
    await fuseOperation(ops, "release", "/draft", handle);
  });

  test(`save before Restart retains an open ${existing ? "existing" : "new"} file after a storage failure`, async () => {
    const { vfs, db } = await createNodeVirtualFileSystem();
    vfs.mkdirSync("/workspace");
    if (existing) vfs.writeFileSync("/workspace/draft", "old");
    const ops = makeFUSEOps(vfs, "/workspace");
    const handle = existing
      ? await fuseOperation(ops, "open", "/draft", 2)
      : await fuseOperation(ops, "create", "/draft", 0o644);
    const bytes = Buffer.from("new");
    await fuseOperation(ops, "write", "/draft", handle, bytes, bytes.length, 0);
    db.run(
      `CREATE TRIGGER refuse_save BEFORE ${existing ? "UPDATE" : "INSERT"} ON vfs_nodes BEGIN SELECT RAISE(FAIL, 'fixture storage is full'); END`,
    );
    const saved = emptyComputer();
    const rpc = createSyncServer(db);
    await assert.rejects(
      pullOnce(saved.db, rpc, undefined, { flushOpenFiles: true }),
      /fixture storage is full/,
    );
    db.run("DROP TRIGGER refuse_save");
    await pullOnce(saved.db, rpc, undefined, { flushOpenFiles: true });
    assert.equal(saved.fs.readFileSync("/workspace/draft", "utf8"), "new");
    await fuseOperation(ops, "release", "/draft", handle);
  });
}

test("save before Restart propagates shim reconciliation failure", async () => {
  const saved = emptyComputer();
  const guest = emptyComputer();
  const rpc = createSyncServer(guest.db, {
    beforeFetch() {
      throw new Error("Workspace reconciliation timed out");
    },
  });
  await assert.rejects(
    pullOnce(saved.db, rpc, undefined, { flushOpenFiles: true }),
    /Workspace reconciliation timed out/,
  );
});

test("save before Restart refuses a peer that does not verify its open-file snapshot", async () => {
  const saved = emptyComputer();
  const guest = emptyComputer();
  const rpc = createSyncServer(guest.db);
  const peer = {
    async fetchChanges(input) {
      const snapshot = await rpc.fetchChanges(input);
      delete snapshot.openFilesFlushed;
      return snapshot;
    },
  };
  await assert.rejects(
    pullOnce(saved.db, peer, undefined, { flushOpenFiles: true }),
    /could not confirm.*open files.*saved/,
  );
});

test("ordinary sync stays available without a requested open-file flush confirmation", async () => {
  const saved = emptyComputer();
  const guest = emptyComputer();
  guest.fs.writeFileSync("/ordinary.txt", "ordinary sync remains available");
  const rpc = createSyncServer(guest.db);
  const peer = {
    async fetchChanges(input) {
      const snapshot = await rpc.fetchChanges(input);
      delete snapshot.openFilesFlushed;
      return snapshot;
    },
    hasObjects: (hashes) => rpc.hasObjects(hashes),
    fetchObjects: (hashes) => rpc.fetchObjects(hashes),
  };
  await pullOnce(saved.db, peer);
  assert.equal(
    saved.fs.readFileSync("/ordinary.txt", "utf8"),
    "ordinary sync remains available",
  );
});

for (const existing of [false, true]) {
  test(`Restart holds writes to an open ${existing ? "existing" : "new"} file until its checkpoint lease closes`, async () => {
    const { vfs, db } = await createNodeVirtualFileSystem();
    vfs.mkdirSync("/workspace");
    if (existing) vfs.writeFileSync("/workspace/draft", "old");
    const ops = makeFUSEOps(vfs, "/workspace");
    const handle = existing
      ? await fuseOperation(ops, "open", "/draft", 2)
      : await fuseOperation(ops, "create", "/draft", 0o644);
    const savedBytes = Buffer.from("saved");
    await fuseOperation(
      ops,
      "write",
      "/draft",
      handle,
      savedBytes,
      savedBytes.length,
      0,
    );
    const rpc = createSyncServer(db);
    const checkpoint = await rpc.fetchChanges({ holdWrites: true });
    assert.ok(
      checkpoint.writeBarrier,
      "the guest must confirm its write barrier",
    );
    const barrier = checkpoint.writeBarrier;
    try {
      await checkpoint.stream.cancel();
      const saved = emptyComputer();
      await pullOnce(saved.db, rpc, undefined, { flushOpenFiles: true });
      const lateBytes = Buffer.from("later");
      await assert.rejects(
        fuseOperation(
          ops,
          "write",
          "/draft",
          handle,
          lateBytes,
          lateBytes.length,
          0,
        ),
        /write failed/,
      );
      assert.throws(
        () => vfs.writeFileSync("/workspace/new", "late"),
        /paused.*saving/,
      );
      assert.throws(() => vfs.unlinkSync("/workspace/draft"), /paused.*saving/);
      assert.equal(saved.fs.readFileSync("/workspace/draft", "utf8"), "saved");
    } finally {
      barrier[Symbol.dispose]();
    }
    const resumed = Buffer.from("again");
    await fuseOperation(
      ops,
      "write",
      "/draft",
      handle,
      resumed,
      resumed.length,
      0,
    );
    await fuseOperation(ops, "release", "/draft", handle);
    assert.equal(vfs.readFileSync("/workspace/draft", "utf8"), "again");
  });
}

for (const end of ["dispose", "disconnect"]) {
  test(`Restart's remote write barrier releases on ${end}`, async (t) => {
    const { vfs, db } = await createNodeVirtualFileSystem();
    vfs.mkdirSync("/workspace");
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    t.after(async () => {
      for (const socket of server.clients) socket.terminate();
      await new Promise((resolve) => server.close(resolve));
    });
    server.on("connection", (socket) =>
      acceptWebSocketSession(socket, createSyncServer(db)),
    );
    await once(server, "listening");
    const socket = new WebSocket(`ws://127.0.0.1:${server.address().port}`);
    t.after(() => socket.terminate());
    await once(socket, "open");
    const rpc = newWebSocketRpcSession(socket);
    t.after(() => rpc[Symbol.dispose]());
    const checkpoint = await rpc.fetchChanges({ holdWrites: true });
    await checkpoint.stream.cancel();
    assert.throws(
      () => vfs.writeFileSync("/workspace/draft", "late"),
      /paused.*saving/,
    );
    if (end === "dispose") checkpoint.writeBarrier[Symbol.dispose]();
    else socket.close();
    await until("the remote checkpoint released guest writes", () => {
      try {
        vfs.writeFileSync("/workspace/draft", "resumed");
        return true;
      } catch (cause) {
        if (cause.code === "EROFS") return false;
        throw cause;
      }
    });
    assert.equal(vfs.readFileSync("/workspace/draft", "utf8"), "resumed");
  });
}

test("a peer push already streaming cannot write through a Restart checkpoint", async () => {
  const { vfs, db } = await createNodeVirtualFileSystem();
  vfs.mkdirSync("/workspace");
  const rpc = createSyncServer(db);
  let finish;
  const changes = new ReadableStream({
    start(controller) {
      finish = () => controller.close();
    },
  });
  const pushing = rpc.push({ senderRev: 0, changes });
  const checkpoint = await rpc.fetchChanges({ holdWrites: true });
  try {
    finish();
    await assert.rejects(pushing, /paused.*saving/);
  } finally {
    checkpoint.writeBarrier[Symbol.dispose]();
    await checkpoint.stream.cancel();
  }
});

test("a disk shim refuses a write barrier it cannot enforce", async () => {
  const { db } = await createNodeVirtualFileSystem();
  await assert.rejects(
    createSyncServer(db, { canBlockWrites: false }).fetchChanges({
      holdWrites: true,
    }),
    /cannot pause file writes safely/,
  );
});

test("one checkpoint cannot release another checkpoint's write hold", async () => {
  const { vfs, db } = await createNodeVirtualFileSystem();
  vfs.mkdirSync("/workspace");
  const rpc = createSyncServer(db);
  const first = await rpc.fetchChanges({ holdWrites: true });
  const second = await rpc.fetchChanges({ holdWrites: true });
  first.writeBarrier[Symbol.dispose]();
  first.writeBarrier[Symbol.dispose]();
  assert.throws(
    () => vfs.writeFileSync("/workspace/draft", "late"),
    /paused.*saving/,
  );
  second.writeBarrier[Symbol.dispose]();
  vfs.writeFileSync("/workspace/draft", "kept");
  assert.equal(vfs.readFileSync("/workspace/draft", "utf8"), "kept");
  await first.stream.cancel();
  await second.stream.cancel();
});
