/* global console, process, setTimeout */
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { randomBytes } from "node:crypto";
import childProcess, { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { ReadableStream } from "node:stream/web";
import { newWebSocketRpcSession } from "@fungi.computer/capnweb";
import { WebSocket, WebSocketServer } from "ws";
import fs, { existsSync } from "node:fs";
import files, {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  rename,
  rm,
  stat,
  symlink,
  truncate,
  utimes,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:net";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { performance } from "node:perf_hooks";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import test, { after } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { fileURLToPath, URL } from "node:url";
import { build } from "esbuild";
import { bundleComputerd } from "../scripts/bundle.mjs";
import { hangLimitMs } from "../../../tooling/repository/scripts/test-limits.mjs";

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
      export { sameStamp, settledStamp } from "./upstream/computerd/src/shim/file-stamp.ts";
      export { WritebackPass } from "./upstream/computerd/src/shim/disk-writeback.ts";
      export { makeFUSEOps } from "./upstream/computerd/src/fuse/driver.ts";
      export { createNodeVirtualFileSystem } from "./upstream/computerd/src/fuse/vfs.ts";
      export { clearOldVersions, openStore } from "./upstream/computerd/src/fuse/store.ts";
      export { createSyncServer, acceptWebSocketSession } from "@cloudflare/computer-rpc/server";
      export { pullOnce, pushOnce } from "@cloudflare/computer-rpc/driver";
      export { RpcTarget } from "@fungi.computer/capnweb";
      export { readWatermark } from "@cloudflare/dofs";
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
  sameStamp,
  settledStamp,
  WritebackPass,
  makeFUSEOps,
  createNodeVirtualFileSystem,
  clearOldVersions,
  openStore,
  createSyncServer,
  acceptWebSocketSession,
  pullOnce,
  pushOnce,
  RpcTarget,
  readWatermark,
  Database,
  initializeSchema,
  SQLiteWorkspaceProvider,
  removeEntry,
  SQLiteTestStorage,
  listWriteBuffers,
} = createRequire(import.meta.url)(fixturePath);
const sqliteRepetitions = Number(process.env.SHIM_SQLITE_REPETITIONS ?? 1);
assert.ok(Number.isSafeInteger(sqliteRepetitions) && sqliteRepetitions > 0);

// The hosted driver has its own DOFS origin tracking. Bundle its real graph
// separately instead of substituting the daemon's different DOFS owner.
const vendorRoot = fileURLToPath(
  new URL("../../../forks/cloudflare-computer/vendor/", import.meta.url),
);
const vendorPath = join(fixtureDirectory, "host.cjs");
await build({
  stdin: {
    contents: `
    export { pullOnce, pushOnce } from "${vendorRoot}rpc/src/sync-driver.ts";
    export { Database, initializeSchema, SQLiteWorkspaceProvider, readWatermark } from "@cloudflare/dofs";
    export { SQLiteTestStorage } from "@cloudflare/dofs/testing";
  `,
    resolveDir: packageRoot,
    sourcefile: "host-fixture.ts",
    loader: "ts",
  },
  outfile: vendorPath,
  bundle: true,
  platform: "node",
  format: "cjs",
  alias: {
    "@cloudflare/dofs/testing": join(vendorRoot, "dofs/src/testing.ts"),
    "@cloudflare/dofs": join(vendorRoot, "dofs/src/index.ts"),
  },
});
const vendor = createRequire(import.meta.url)(vendorPath);
function emptyHostComputer() {
  const db = new vendor.Database(new vendor.SQLiteTestStorage());
  vendor.initializeSchema(db, () => Date.now());
  return { db, fs: new vendor.SQLiteWorkspaceProvider(db) };
}

// Register tests only after both asynchronous fixture builds. An early test
// can finish the root suite during a later top-level await and run its cleanup.
test(
  "each device is fenced once, against the time before its writeback",
  { skip: process.platform !== "linux" },
  async (t) => {
    let wall = 10_000;
    t.mock.method(Date, "now", () => wall);
    const paths = [];
    t.mock.method(
      childProcess,
      "execFile",
      (_command, args, _options, callback) => {
        paths.push(args[2]);
        wall += 10_000;
        callback(null, "", "");
      },
    );
    const pass = new WritebackPass();
    await pass.fence("/root", 1n);
    await pass.fence("/root/another-file", 1n);
    await pass.fence("/root/submount", 2n);
    assert.deepEqual(paths, ["/root", "/root/submount"]);
    assert.equal(pass.at(1n), 10_000);
    assert.equal(pass.at(2n), 20_000);
    assert.equal(pass.at(3n), undefined);
  },
);

test("disk stamps keep nanoseconds, identity and ctime; fresh or future ctimes are uncertain", () => {
  const at = Date.now();
  const old = BigInt(at - 10_000) * 1_000_000n;
  const stamp = { dev: 1n, ino: 2n, size: 8192n, mtimeNs: old, ctimeNs: old };
  assert.deepEqual(settledStamp(stamp, at), stamp);
  for (const field of ["dev", "ino", "size", "mtimeNs", "ctimeNs"])
    assert.equal(
      sameStamp(stamp, { ...stamp, [field]: stamp[field] + 1n }),
      false,
      field,
    );
  for (const time of [at - 1, at, at + 10_000]) {
    const fresh = BigInt(time) * 1_000_000n;
    assert.deepEqual(settledStamp({ ...stamp, mtimeNs: fresh }, at), {
      ...stamp,
      mtimeNs: fresh,
    });
    assert.equal(settledStamp({ ...stamp, ctimeNs: fresh }, at), undefined);
  }
});

test("a mid-walk write is not settled by the next fence before its own age budget", () => {
  const firstFence = 1_800_000_000_000;
  const writtenAt = firstFence + 29_000;
  const ctimeNs = BigInt(writtenAt) * 1_000_000n;
  const stamp = {
    dev: 1n,
    ino: 2n,
    size: 1024n ** 3n,
    mtimeNs: ctimeNs,
    ctimeNs,
  };
  assert.equal(settledStamp(stamp, firstFence, firstFence), undefined);
  // The walk took 30 seconds; this 1-GiB stamp is only one second old.
  assert.equal(settledStamp(stamp, firstFence + 30_000, firstFence), undefined);
  assert.equal(settledStamp(stamp, writtenAt, firstFence), undefined);
  assert.equal(settledStamp(stamp, writtenAt + 22_480, firstFence), undefined);
  assert.deepEqual(settledStamp(stamp, writtenAt + 22_481, firstFence), stamp);
});

test("a future ctime ages from its first-seen fence with the same strict budget", () => {
  const firstSeen = 1_800_000_000_000;
  const future = BigInt(firstSeen + 3_600_000) * 1_000_000n;
  const stamp = {
    dev: 1n,
    ino: 2n,
    size: 1024n ** 2n,
    mtimeNs: future,
    ctimeNs: future,
  };
  assert.equal(settledStamp(stamp, firstSeen + 2020, firstSeen), undefined);
  assert.deepEqual(settledStamp(stamp, firstSeen + 2021, firstSeen), stamp);
  assert.equal(settledStamp(stamp, firstSeen + 2021), undefined);
});

test("settlement is strictly older than 2s plus size at 50MiB/s", () => {
  const at = 1_800_000_000_000;
  const nowNs = BigInt(at) * 1_000_000n;
  for (const size of [
    0n,
    1n,
    50n * 1024n ** 2n,
    1024n ** 3n,
    10n * 1024n ** 3n,
  ]) {
    const boundary =
      2_000_000_000n + (size * 1_000_000_000n) / (50n * 1024n ** 2n);
    const stamp = {
      dev: 1n,
      ino: 2n,
      size,
      mtimeNs: 0n,
      ctimeNs: nowNs - boundary,
    };
    assert.equal(settledStamp(stamp, at), undefined, `boundary size=${size}`);
    const older = { ...stamp, ctimeNs: stamp.ctimeNs - 1n };
    assert.deepEqual(settledStamp(older, at), older, `older size=${size}`);
  }
});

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

/** The shims to end before their folder goes away: a watch loop may be writing. */
const mounted = new Map();

/** One attached folder served by the real shim, synced as the Computer does. */
async function attach(t, root, computer = emptyComputer(), options = {}) {
  const { vfs, db } = await createNodeVirtualFileSystem();
  const shim = await mountShim({ vfs, mountPoint: root, ...options });
  mounted.set(root, [...(mounted.get(root) ?? []), shim]);
  // Every save here is one while no command runs, as the daemon asks for it.
  const rpc = createSyncServer(db, {
    beforeApply: async () => {
      await shim.reconcileNow({ commandRanAt: 0, deferOutgoing: true });
    },
    afterApply: () => shim.flush(),
    beforeFetch: ({ last }) =>
      shim.reconcileNow(last ? {} : { commandRanAt: 0 }),
  });
  return {
    ...computer,
    computer,
    vfs,
    shim,
    rpc,
    pull: () => pullOnce(computer.db, rpc),
    push: () => pushOnce(computer.db, rpc),
  };
}

/** `attached/` is shared. `outside/` sits beside it and must never change. */
async function fixture(t) {
  const work = await mkdtemp(join(tmpdir(), "computerd-shim-"));
  const root = join(work, "attached");
  t.after(async () => {
    for (const shim of mounted.get(root) ?? []) await shim.unmount();
    await rm(work, { recursive: true, force: true });
  });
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

/** One byte more than Node reads in one call; sparse, so it costs no disk. */
async function tooLarge(path) {
  await writeFile(path, "");
  await truncate(path, 2 ** 31);
}

test("a pull names what it could not save, and nothing else", async (t) => {
  const { root } = await fixture(t);
  const logged = [];
  for (const level of ["error", "warn", "log"])
    t.mock.method(console, level, (...line) => logged.push(line));
  await tooLarge(join(root, "important/video-secret.raw"));
  // Never saved by design, so not a file anybody expects to keep.
  await mkdir(join(root, "node_modules/pkg"), { recursive: true });
  await tooLarge(join(root, "node_modules/pkg/blob.bin"));
  const socket = createServer().listen(join(root, "app.sock"));
  await once(socket, "listening");
  t.after(() => socket.close());
  const side = await attach(t, root);

  const unsavedFiles = {
    paths: [`${root}/important/video-secret.raw`],
    total: 1,
  };
  const first = await side.pull();
  assert.deepEqual(first.unsavedFiles, unsavedFiles);
  assert.equal(side.fs.existsSync(`${root}/important/keep.txt`), true);
  // Nothing changed since, so this pull ends early: it must still say so.
  const second = await side.pull();
  assert.equal(second.applied, 0);
  assert.deepEqual(second.unsavedFiles, unsavedFiles);
  // The Hub's own driver reads the same report.
  const host = emptyHostComputer();
  const hosted = await vendor.pullOnce(host.db, side.rpc);
  assert.deepEqual(hosted.unsavedFiles, unsavedFiles);

  assert.equal(logged.length, 1, "said once, however often it is retried");
  assert.doesNotMatch(JSON.stringify(logged), /video-secret|important|raw/u);

  await rm(join(root, "important/video-secret.raw"));
  assert.equal("unsavedFiles" in (await side.pull()), false);
});

test("a long list is counted whole and names the first 20", async (t) => {
  const { root } = await fixture(t);
  t.mock.method(console, "error", () => undefined);
  for (let index = 0; index < 23; index++)
    await tooLarge(join(root, `big-${String(index).padStart(2, "0")}`));
  const side = await attach(t, root);
  const { unsavedFiles } = await side.pull();
  assert.equal(unsavedFiles.total, 23);
  assert.equal(unsavedFiles.paths.length, 20);
  assert.equal(unsavedFiles.paths[0], `${root}/big-00`);
  assert.equal(unsavedFiles.paths[19], `${root}/big-19`);
});

const outOfMemory = () => {
  throw Object.assign(new Error("cannot store /secret-name"), {
    code: "SQLITE_NOMEM",
  });
};

test("a store that refuses a file fails the save, but keeps every other file", async (t) => {
  const { root } = await fixture(t);
  const logged = [];
  t.mock.method(console, "error", (...line) => logged.push(line));
  await tooLarge(join(root, "disk.raw"));
  await writeFile(join(root, "important/secret-name.db"), "rows\n");
  // Never saved by design, so its failure is nobody's loss.
  await mkdir(join(root, "node_modules/pkg"), { recursive: true });
  await writeFile(join(root, "node_modules/pkg/index.js"), "code\n");
  const side = await attach(t, root);
  await side.pull();
  await writeFile(join(root, "important/secret-name.db"), "more rows\n");
  await writeFile(join(root, "important/keep.txt"), "kept again\n");
  await writeFile(join(root, "node_modules/pkg/index.js"), "more code\n");
  const store = side.vfs.provider;
  const link = store.linkChunksSync.bind(store);
  const refusing = t.mock.method(store, "linkChunksSync", (path, ...rest) =>
    /secret-name|node_modules/u.test(path)
      ? outOfMemory()
      : link(path, ...rest),
  );

  const unsavedFiles = {
    paths: [`${root}/disk.raw`, `${root}/important/secret-name.db`],
    total: 2,
    failed: 1,
  };
  assert.deepEqual((await side.pull()).unsavedFiles, unsavedFiles);
  assert.equal(
    side.fs.readFileSync(`${root}/important/keep.txt`, "utf8"),
    "kept again\n",
  );
  const host = emptyHostComputer();
  const hosted = await vendor.pullOnce(host.db, side.rpc);
  assert.deepEqual(hosted.unsavedFiles, unsavedFiles);
  assert.doesNotMatch(JSON.stringify(logged), /secret-name/u);

  // Room again: the same file is taken, and only the large one is left out.
  refusing.mock.restore();
  assert.deepEqual((await side.pull()).unsavedFiles, {
    paths: [`${root}/disk.raw`],
    total: 1,
  });
  assert.equal(
    side.fs.readFileSync(`${root}/important/secret-name.db`, "utf8"),
    "more rows\n",
  );
});

test("a folder the store cannot create fails the save until it can", async (t) => {
  const { root } = await fixture(t);
  t.mock.method(console, "error", () => undefined);
  const side = await attach(t, root);
  await side.pull();
  await mkdir(join(root, "empty"));
  const refusing = t.mock.method(side.vfs, "mkdirSync", outOfMemory);
  assert.deepEqual((await side.pull()).unsavedFiles, {
    paths: [`${root}/empty/`],
    total: 1,
    failed: 1,
  });
  refusing.mock.restore();
  assert.equal("unsavedFiles" in (await side.pull()), false);
  assert.equal(side.fs.existsSync(`${root}/empty`), true);
});

test("a deletion the store refuses fails the save and is tried again", async (t) => {
  const { root } = await fixture(t);
  t.mock.method(console, "error", () => undefined);
  const side = await attach(t, root);
  await side.pull();
  await rm(join(root, "cloned/README"));
  const refusing = t.mock.method(side.vfs, "unlinkSync", outOfMemory);
  assert.deepEqual((await side.pull()).unsavedFiles, {
    paths: [`${root}/cloned/README`],
    total: 1,
    failed: 1,
  });
  refusing.mock.restore();
  assert.equal("unsavedFiles" in (await side.pull()), false);
  assert.equal(side.fs.existsSync(`${root}/cloned/README`), false);
});

test("a file the Computer replaced meanwhile is reported, not dropped", async (t) => {
  const { root } = await fixture(t);
  storeInMemory(t);
  t.mock.method(console, "error", () => undefined);
  const side = await attach(t, root);
  await side.shim.reconcileNow();
  // Both sides made `taken` and neither has seen the other's.
  await writeFile(join(root, "taken"), "mine\n");
  side.vfs.mkdirSync(`${root}/taken`);
  assert.deepEqual((await side.shim.reconcileNow()).unsavedFiles, {
    paths: [`${root}/taken`],
    total: 1,
  });
});

/** The most bytes this process may put in one file, as the kernel enforces it. */
const limitFileSize = (bytes) =>
  spawnSync("prlimit", [`--pid=${process.pid}`, `--fsize=${bytes}:`]).status ===
  0;
const canLimit = limitFileSize("unlimited");

/**
 * A disk with room for the first 100,000 bytes of a file and no more: the write
 * is cut off part way, as on a full disk. Returns how to give the room back.
 */
function fullDisk(t) {
  assert.equal(limitFileSize(100_000), true);
  const free = () => assert.equal(limitFileSize("unlimited"), true);
  t.after(free);
  return free;
}

/**
 * That limit holds for every file of this process, so also for the store, which
 * has room here: no folder takes its file, and it is in memory.
 */
function storeInMemory(t) {
  t.mock.method(fs, "mkdtempSync", () => {
    throw new Error("no room for a store");
  });
}

const fullDiskTest = { skip: canLimit ? false : "needs prlimit" };
const saved = Buffer.alloc(1_500_000, "saved ");

test(
  "waking on a full disk leaves no cut-off file and saves none",
  fullDiskTest,
  async (t) => {
    const { root } = await fixture(t);
    storeInMemory(t);
    t.mock.method(console, "error", () => undefined);
    t.mock.method(console, "warn", () => undefined);
    const side = await attach(t, root);
    await side.pull();
    side.fs.writeFileSync(`${root}/important/rows.db`, saved);
    side.fs.writeFileSync(`${root}/important/small.txt`, "small\n");
    const free = fullDisk(t);
    await side.push();
    assert.deepEqual((await readdir(join(root, "important"))).sort(), [
      "keep.txt",
      "small.txt",
      "sub",
    ]);
    const unplacedFiles = { paths: [`${root}/important/rows.db`], total: 1 };
    for (const save of ["first", "second"]) {
      const pulled = await side.pull();
      assert.deepEqual(pulled.unplacedFiles, unplacedFiles, save);
      // The Computer has it whole, so nobody is asked to give it up.
      assert.equal("unsavedFiles" in pulled, false);
      assert.deepEqual(
        side.fs.readFileSync(`${root}/important/rows.db`),
        saved,
      );
    }
    // The Hub's own driver reads the same list.
    const host = emptyHostComputer();
    const hosted = await vendor.pullOnce(host.db, side.rpc);
    assert.deepEqual(hosted.unplacedFiles, unplacedFiles);
    assert.equal("unsavedFiles" in hosted, false);
    // Room again: the next save puts the file in place without being told to.
    free();
    assert.equal("unplacedFiles" in (await side.pull()), false);
    assert.deepEqual(await readFile(join(root, "important/rows.db")), saved);
    assert.deepEqual(side.fs.readFileSync(`${root}/important/rows.db`), saved);
  },
);

test(
  "an edit from outside on a full disk keeps the old file and the edit",
  fullDiskTest,
  async (t) => {
    const { root } = await fixture(t);
    storeInMemory(t);
    t.mock.method(console, "error", () => undefined);
    t.mock.method(console, "warn", () => undefined);
    const file = join(root, "important/keep.txt");
    await chmod(file, 0o750);
    const side = await attach(t, root);
    await side.pull();
    side.fs.writeFileSync(file, saved);
    const free = fullDisk(t);
    await side.push();
    for (const save of ["first", "second"]) {
      assert.deepEqual(
        (await side.pull()).unplacedFiles,
        { paths: [file], total: 1 },
        save,
      );
      assert.equal(await text(file), "keep\n");
      assert.deepEqual(side.fs.readFileSync(file), saved);
    }
    assert.deepEqual((await readdir(join(root, "important"))).sort(), [
      "keep.txt",
      "sub",
    ]);
    free();
    assert.equal("unplacedFiles" in (await side.pull()), false);
    assert.deepEqual(await readFile(file), saved);
    assert.equal((await lstat(file)).mode & 0o7777, 0o750);
  },
);

test(
  "a file a program writes while an edit waits for room is still its save",
  fullDiskTest,
  async (t) => {
    const { root } = await fixture(t);
    storeInMemory(t);
    t.mock.method(console, "error", () => undefined);
    t.mock.method(console, "warn", () => undefined);
    const file = join(root, "important/keep.txt");
    const side = await attach(t, root);
    await side.pull();
    side.fs.writeFileSync(file, saved);
    const free = fullDisk(t);
    await side.push();
    await writeFile(file, "written by a program\n");
    // Also when the daemon looks at the failed entry again before the save.
    await side.shim.flush();
    assert.equal("unplacedFiles" in (await side.pull()), false);
    assert.equal(side.fs.readFileSync(file, "utf8"), "written by a program\n");
    free();
    await side.pull();
    assert.equal(await text(file), "written by a program\n");
  },
);

test("a file made again right after its deletion was saved stays", async (t) => {
  const { root } = await fixture(t);
  const file = join(root, "important/keep.txt");
  const side = await attach(t, root);
  await side.pull();
  await rm(file);
  await side.pull();
  // The watch loop has yet to hear of the deletion the pull made in the store.
  await writeFile(file, "made again\n");
  side.vfs.writeFileSync(`${root}/after.txt`, "later\n");
  await until("the watch loop to pass the deletion", () =>
    existsSync(join(root, "after.txt")),
  );
  assert.equal(await text(file), "made again\n");
  await side.pull();
  assert.equal(side.fs.readFileSync(file, "utf8"), "made again\n");
});

/** How often the folder itself is read; every full check reads it once. */
function countChecks(t, root) {
  const read = files.readdir;
  let count = 0;
  t.mock.method(files, "readdir", (path, ...rest) => {
    if (path === root) count++;
    return read(path, ...rest);
  });
  return () => count;
}

/** Save until two saves in a row found nothing to look at. */
async function untilIdle(side, checks) {
  await until("the folder's reports to be believed", async () => {
    const before = checks();
    await side.pull();
    await side.pull();
    return checks() === before;
  });
}

test("a folder nobody touches is not read again", async (t) => {
  const { root } = await fixture(t);
  const checks = countChecks(t, root);
  const side = await attach(t, root);
  await untilIdle(side, checks);
  const before = checks();
  await new Promise((resolve) => setTimeout(resolve, 1_200));
  assert.equal(checks(), before, "nothing reads the folder without a request");
  for (let save = 0; save < 5; save++) await side.pull();
  assert.equal(checks(), before);
  // After a command, and for a last save, every file is looked at.
  await side.shim.reconcileNow({ commandRanAt: performance.now() });
  await side.shim.reconcileNow();
  assert.equal(checks(), before + 2);
});

test("a save does not wait behind walks that a timer queued", async (t) => {
  const { root } = await fixture(t);
  const read = files.readdir;
  t.mock.method(files, "readdir", async (path, ...rest) => {
    if (path === root) await new Promise((resolve) => setTimeout(resolve, 100));
    return await read(path, ...rest);
  });
  const checks = countChecks(t, root);
  // Nothing is believed here, so the timer walks each time.
  const side = await attach(t, root, emptyComputer(), {
    pollIntervalMs: 5,
    watchedFoldersMax: 0,
  });
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  const before = checks();
  await side.pull();
  assert.ok(checks() - before <= 2, `${checks() - before} walks`);
});

test("the next save has every kind of change in an idle folder", async (t) => {
  const { root, outside } = await fixture(t);
  const checks = countChecks(t, root);
  const side = await attach(t, root);
  const at = (path) => join(root, path);
  const saved = (path) => side.fs.readFileSync(at(path), "utf8");
  const next = async (change) => {
    await untilIdle(side, checks);
    await change();
    await side.pull();
  };

  await next(() => writeFile(at("important/sub/deep.txt"), "edited\n"));
  assert.equal(saved("important/sub/deep.txt"), "edited\n");
  // An editor's save: a new file takes the old one's name.
  await next(async () => {
    await writeFile(at("important/new"), "replaced\n");
    await rename(at("important/new"), at("important/keep.txt"));
  });
  assert.equal(saved("important/keep.txt"), "replaced\n");
  await next(() => rm(at("important/sub/deep.txt")));
  assert.equal(side.fs.existsSync(at("important/sub/deep.txt")), false);
  // Folders made since the last check, with files in them at once and later.
  await next(async () => {
    await mkdir(at("a/b/c"), { recursive: true });
    await writeFile(at("a/b/c/one"), "1\n");
  });
  assert.equal(saved("a/b/c/one"), "1\n");
  await next(() => writeFile(at("a/b/c/two"), "2\n"));
  assert.equal(saved("a/b/c/two"), "2\n");
  // Another folder takes the place of one that moved away.
  await next(async () => {
    await rename(at("a"), join(outside, "a"));
    await mkdir(at("a/b/c"), { recursive: true });
  });
  assert.equal(side.fs.existsSync(at("a/b/c/one")), false);
  await next(() => writeFile(at("a/b/c/three"), "3\n"));
  assert.equal(saved("a/b/c/three"), "3\n");
  // One that moved in, and its files after that.
  await next(() => rename(join(outside, "a"), at("moved")));
  assert.equal(saved("moved/b/c/one"), "1\n");
  await next(() => writeFile(at("moved/b/c/one"), "later\n"));
  assert.equal(saved("moved/b/c/one"), "later\n");
  await next(() => symlink("important", at("link")));
  assert.equal(side.fs.lstatSync(at("link")).isSymbolicLink(), true);
});

for (const person of ["file", "folder"])
  test(`a new ${person} meets the Computer's entry of that name before it is applied`, async (t) => {
    const { root } = await fixture(t);
    const side = await attach(t, root);
    await side.pull();
    await side.push();
    await side.pull();
    const x = join(root, "x");
    // Since the last save, so neither side has heard of the other's.
    if (person === "file") {
      await writeFile(x, "the person's");
      side.fs.mkdirSync(x);
      side.fs.writeFileSync(join(x, "a"), "the Computer's");
    } else {
      await mkdir(x);
      await writeFile(join(x, "a"), "the person's");
      side.fs.writeFileSync(x, "the Computer's");
    }
    await side.push();
    const placed = person === "file" ? join(x, "a") : x;
    assert.equal(await text(placed), "the Computer's");
    for (const step of [side.pull, side.push, side.pull]) await step();
    assert.equal(await text(placed), "the Computer's");
    assert.equal(side.fs.readFileSync(placed, "utf8"), "the Computer's");
  });

test("an edit during a check is in the next save", async (t) => {
  const { root } = await fixture(t);
  const checks = countChecks(t, root);
  const side = await attach(t, root);
  await untilIdle(side, checks);
  const file = join(root, "cloned/README");
  await writeFile(join(root, "zz-last"), "makes the next save look\n");
  const look = fs.lstatSync;
  const mocked = t.mock.method(fs, "lstatSync", (path, ...rest) => {
    const entry = look(path, ...rest);
    if (path === file) {
      mocked.mock.restore();
      fs.writeFileSync(file, "after the look at it\n");
    }
    return entry;
  });
  await side.pull();
  await side.pull();
  assert.equal(side.fs.readFileSync(file, "utf8"), "after the look at it\n");
});

test(
  "a folder whose changes the system does not report is read at every save",
  { skip: process.platform !== "linux" },
  async (t) => {
    const { root } = await fixture(t);
    const checks = countChecks(t, root);
    const kind = files.statfs;
    const network = t.mock.method(files, "statfs", async (path) => ({
      ...(await kind(path)),
      type: 0x6969, // NFS
    }));
    const cases = [
      ["on a network drive", {}],
      ["with more folders than it may watch", { watchedFoldersMax: 2 }],
    ];
    for (const [why, options] of cases) {
      const side = await attach(t, root, emptyComputer(), options);
      await side.pull();
      await writeFile(join(root, "edit.txt"), why);
      await side.pull();
      assert.equal(side.fs.readFileSync(join(root, "edit.txt"), "utf8"), why);
      const before = checks();
      for (let save = 0; save < 3; save++) await side.pull();
      assert.equal(checks(), before + 3, why);
      await side.shim.unmount();
      network.mock.restore();
    }
  },
);

test(
  "a change without a report is saved within a minute, and then at every save",
  { skip: process.platform !== "linux" },
  async (t) => {
    const { root, outside } = await fixture(t);
    // A write through a name outside the folder is reported there, not here.
    const file = join(root, "important/keep.txt");
    await link(file, join(outside, "same-file"));
    const checks = countChecks(t, root);
    const side = await attach(t, root);
    await untilIdle(side, checks);
    let now = performance.now();
    t.mock.method(performance, "now", () => now);
    const edit = async (text) => {
      await writeFile(join(outside, "same-file"), text);
      now += 5_000;
      await side.pull();
      return side.fs.readFileSync(file, "utf8");
    };
    assert.equal(await edit("first\n"), "keep\n");
    now += 60_000;
    assert.equal(await edit("first\n"), "first\n");
    assert.equal(await edit("the second\n"), "the second\n");
    assert.equal(await edit("and the third\n"), "and the third\n");
  },
);

test("a lookup in a folder with very many files reads one entry of it", () => {
  const { db, fs } = emptyComputer();
  fs.mkdirSync("/many");
  const statements = [];
  const all = db.all.bind(db);
  db.all = (sql, ...values) => {
    statements.push([sql, values]);
    return all(sql, ...values);
  };
  assert.equal(fs.existsSync("/many/file"), false);
  const plan = statements
    .filter(([sql]) => sql.includes("vfs_dirents"))
    .flatMap(([sql, values]) => all(`EXPLAIN QUERY PLAN ${sql}`, ...values))
    .map(({ detail }) => detail);
  assert.ok(
    plan.some((step) => step.includes("(parent_inode=? AND name=?)")),
    plan.join("\n"),
  );
});

test("a half-written file a dead daemon left is never saved and goes away", async (t) => {
  const { root } = await fixture(t);
  const name = ".computerd-3f0c1f0e-7d4b-4f60-9d5c-0a1b2c3d4e5f.partial";
  const left = join(root, "important", name);
  await writeFile(left, "half");
  const side = await attach(t, root);
  assert.equal("unsavedFiles" in (await side.pull()), false);
  assert.equal(side.fs.existsSync(left), false);
  // Another daemon on the same folder may be writing it right now.
  assert.equal(existsSync(left), true);
  await utimes(left, 1, 1);
  await side.pull();
  assert.equal(existsSync(left), false);
  assert.equal(side.fs.existsSync(left), false);
});

test(
  "a file marked read-only is not replaced",
  { skip: process.getuid?.() === 0 },
  async (t) => {
    const { root } = await fixture(t);
    t.mock.method(console, "error", () => undefined);
    t.mock.method(console, "warn", () => undefined);
    const file = join(root, "important/keep.txt");
    const side = await attach(t, root);
    await side.pull();
    await chmod(file, 0o440);
    side.fs.writeFileSync(file, "changed\n");
    await side.push();
    assert.equal(await text(file), "keep\n");
    assert.deepEqual((await side.pull()).unplacedFiles, {
      paths: [file],
      total: 1,
    });
    assert.equal(side.fs.readFileSync(file, "utf8"), "changed\n");
  },
);

/** Run `act` when the daemon next starts a partial file. */
function whenWriting(t, act) {
  const write = files.writeFile;
  const mocked = t.mock.method(files, "writeFile", async (path, ...rest) => {
    if (!/\.computerd-.*\.partial$/u.test(String(path)))
      return write(path, ...rest);
    mocked.mock.restore();
    await act();
    return write(path, ...rest);
  });
}

for (const full of [true, false])
  test(
    `a program's edit while the daemon writes is saved, ${full ? "also on a full disk" : "not written over"}`,
    fullDiskTest,
    async (t) => {
      const { root } = await fixture(t);
      storeInMemory(t);
      t.mock.method(console, "error", () => undefined);
      t.mock.method(console, "warn", () => undefined);
      const file = join(root, "important/keep.txt");
      const side = await attach(t, root);
      await side.pull();
      side.fs.writeFileSync(file, saved);
      if (full) fullDisk(t);
      let edited = false;
      whenWriting(t, async () => {
        await writeFile(file, "written meanwhile\n");
        edited = true;
      });
      await side.push();
      assert.equal(edited, true);
      await side.pull();
      assert.equal(side.fs.readFileSync(file, "utf8"), "written meanwhile\n");
      assert.equal(await text(file), "written meanwhile\n");
    },
  );

test("a file a program makes where the daemon puts a new one is kept", async (t) => {
  const { root } = await fixture(t);
  t.mock.method(console, "error", () => undefined);
  t.mock.method(console, "warn", () => undefined);
  const file = join(root, "important/new.txt");
  const side = await attach(t, root);
  await side.pull();
  side.fs.writeFileSync(file, "from outside\n");
  const open = files.open;
  t.mock.method(files, "open", async (path, flags, ...rest) => {
    if (path === file && flags & fs.constants.O_CREAT)
      await writeFile(file, "from a program\n");
    return open(path, flags, ...rest);
  });
  await side.push();
  assert.equal(await text(file), "from a program\n");
  await side.pull();
  assert.equal(side.fs.readFileSync(file, "utf8"), "from a program\n");
});

test(
  "a file that takes a folder's place waits for room too",
  fullDiskTest,
  async (t) => {
    const { root } = await fixture(t);
    storeInMemory(t);
    t.mock.method(console, "error", () => undefined);
    t.mock.method(console, "warn", () => undefined);
    const side = await attach(t, root);
    await side.pull();
    const path = `${root}/important`;
    side.remove(path);
    side.fs.writeFileSync(path, saved);
    const free = fullDisk(t);
    await side.push();
    assert.equal(existsSync(path), false);
    for (const save of ["first", "second"]) {
      const { unplacedFiles } = await side.pull();
      assert.deepEqual(unplacedFiles, { paths: [path], total: 1 }, save);
      assert.deepEqual(side.fs.readFileSync(path), saved);
    }
    free();
    assert.equal("unplacedFiles" in (await side.pull()), false);
    assert.deepEqual(await readFile(path), saved);
  },
);

/** Every handle opened to write `path` gets this done to it first. */
function onOpen(t, path, change) {
  const { open } = files;
  t.mock.method(files, "open", async (opened, flags, ...rest) => {
    const handle = await open(opened, flags, ...rest);
    if (opened === path && flags & fs.constants.O_WRONLY) change(handle);
    return handle;
  });
}

test("a program's file that took the place of a failed new one stays", async (t) => {
  const { root } = await fixture(t);
  t.mock.method(console, "error", () => undefined);
  t.mock.method(console, "warn", () => undefined);
  const side = await attach(t, root);
  await side.pull();
  const file = join(root, "important/new.txt");
  let full = true;
  onOpen(t, file, (handle) => {
    if (!full) return;
    handle.writeFile = async () => {
      await writeFile(join(root, "finished"), "from a program\n");
      await files.rename(join(root, "finished"), file);
      throw Object.assign(new Error("full"), { code: "ENOSPC" });
    };
  });
  side.fs.writeFileSync(file, "from outside\n");
  await side.push();
  assert.equal(await text(file), "from a program\n");
  full = false;
  await side.pull();
  assert.equal(side.fs.readFileSync(file, "utf8"), "from a program\n");
});

for (const [what, name] of [
  ["new", "new.bin"],
  ["existing", "keep.txt"],
])
  test(`a disk that is full only at close never gets its ${what} file saved`, async (t) => {
    const { root } = await fixture(t);
    t.mock.method(console, "error", () => undefined);
    t.mock.method(console, "warn", () => undefined);
    const side = await attach(t, root);
    await side.pull();
    const file = join(root, "important", name);
    let full = true;
    onOpen(t, file, (handle) => {
      const { close } = handle;
      handle.close = async () => {
        if (full) await handle.truncate(1_000);
        await close.call(handle);
        if (full) throw Object.assign(new Error("quota"), { code: "EDQUOT" });
      };
    });
    side.fs.writeFileSync(file, saved);
    await side.push();
    for (const save of ["first", "second"]) {
      const { unplacedFiles } = await side.pull();
      assert.deepEqual(unplacedFiles, { paths: [file], total: 1 }, save);
      assert.deepEqual(side.fs.readFileSync(file), saved, save);
    }
    if (what === "new") assert.equal(existsSync(file), false);
    full = false;
    assert.equal("unplacedFiles" in (await side.pull()), false);
    assert.deepEqual(await readFile(file), saved);
  });

test("a program's file that took the place of one that failed at close stays", async (t) => {
  const { root } = await fixture(t);
  t.mock.method(console, "error", () => undefined);
  t.mock.method(console, "warn", () => undefined);
  const side = await attach(t, root);
  await side.pull();
  const file = join(root, "important/keep.txt");
  let full = true;
  onOpen(t, file, (handle) => {
    const { close } = handle;
    handle.close = async () => {
      await close.call(handle);
      if (!full) return;
      await writeFile(join(root, "finished"), "from a program\n");
      await files.rename(join(root, "finished"), file);
      throw Object.assign(new Error("quota"), { code: "EDQUOT" });
    };
  });
  side.fs.writeFileSync(file, "from outside\n");
  await side.push();
  full = false;
  await side.pull();
  assert.equal(await text(file), "from a program\n");
  assert.equal(side.fs.readFileSync(file, "utf8"), "from a program\n");
});

for (let run = 0; run < sqliteRepetitions; run++)
  test("a program that has the file open goes on writing to the same file", async (t) => {
    const { root } = await fixture(t);
    const path = join(root, "important/rows.db");
    const database = new DatabaseSync(path);
    t.after(() => database.close());
    database.exec("CREATE TABLE rows (name TEXT)");
    const other = join(root, "important/other-name.db");
    await link(path, other);
    const side = await attach(t, root);
    await side.pull();
    const { ino } = await lstat(path);

    // An edit from outside: the same database with one more row.
    const copy = join(fixtureDirectory, "copy.db");
    await writeFile(copy, side.fs.readFileSync(path));
    const outside = new DatabaseSync(copy);
    outside.exec("INSERT INTO rows VALUES ('from outside')");
    outside.close();
    side.fs.writeFileSync(path, await readFile(copy));
    await side.push();
    assert.equal((await lstat(path)).ino, ino);
    database.exec("INSERT INTO rows VALUES ('from the open program')");

    await side.pull();
    await writeFile(copy, side.fs.readFileSync(path));
    const stored = new DatabaseSync(copy);
    assert.deepEqual(
      stored
        .prepare("SELECT name FROM rows ORDER BY rowid")
        .all()
        .map(({ name }) => name),
      ["from outside", "from the open program"],
    );
    stored.close();
    assert.deepEqual(await readFile(other), await readFile(path));
  });

for (const incoming of ["edit", "delete"]) {
  test(`an uncertain disk read never undoes an incoming VFS ${incoming}`, async (t) => {
    const { root } = await fixture(t);
    const path = join(root, "important/keep.txt");
    const side = await attach(t, root);
    await side.pull();
    const walk = files.readdir;
    let changed = false;
    t.mock.method(files, "readdir", (folder, ...args) => {
      if (folder === root && !changed) {
        changed = true;
        if (incoming === "edit") side.vfs.writeFileSync(path, "from VFS\n");
        else side.vfs.unlinkSync(path);
      }
      return walk(folder, ...args);
    });
    await side.shim.reconcileNow();
    assert.equal(changed, true);
    if (incoming === "edit")
      assert.equal(side.vfs.readFileSync(path, "utf8"), "from VFS\n");
    else assert.equal(side.vfs.existsSync(path), false);
    await side.shim.flush();
    if (incoming === "edit") assert.equal(await text(path), "from VFS\n");
    else assert.equal(existsSync(path), false);
  });
}

test("unmount drains an initial disk walk before its folder can go away", async (t) => {
  const { root } = await fixture(t);
  const gate = Promise.withResolvers();
  const reading = Promise.withResolvers();
  const walk = files.readdir;
  t.mock.method(files, "readdir", async (folder, ...args) => {
    if (folder === root) {
      reading.resolve();
      await gate.promise;
    }
    return walk(folder, ...args);
  });
  const { vfs } = await createNodeVirtualFileSystem();
  const shim = await mountShim({ vfs, mountPoint: root });
  mounted.set(root, [shim]);
  await reading.promise;
  let closed = false;
  const closing = shim.unmount().then(() => {
    closed = true;
  });
  try {
    await nextTurn();
    assert.equal(closed, false, "the initial walk is still held");
  } finally {
    gate.resolve();
    await closing;
  }
});

test("a fresh file is read again even when its entire disk stamp collides", async (t) => {
  const { root } = await fixture(t);
  const path = join(root, "important/keep.txt");
  const side = await attach(t, root);
  await side.pull();
  const look = fs.lstatSync;
  const stamp = look(path, { bigint: true });
  t.mock.method(fs, "lstatSync", (file, ...rest) =>
    file === path ? stamp : look(file, ...rest),
  );
  await side.pull();
  await writeFile(path, "next\n");
  await side.pull();
  assert.equal(side.fs.readFileSync(path, "utf8"), "next\n");
});

test("an uncertain read is not made certain by waiting after it", async (t) => {
  const { root } = await fixture(t);
  const path = join(root, "important/keep.txt");
  const side = await attach(t, root);
  await side.pull();
  const look = fs.lstatSync;
  const stamp = look(path, { bigint: true });
  t.mock.method(fs, "lstatSync", (file, ...rest) =>
    file === path ? stamp : look(file, ...rest),
  );
  await side.pull();
  await writeFile(path, "next\n");
  const now = Date.now();
  t.mock.method(Date, "now", () => now + 10_000);
  await side.pull();
  assert.equal(side.fs.readFileSync(path, "utf8"), "next\n");
});

test("a long walk never ages a post-fence stamp into proof", async (t) => {
  const { root } = await fixture(t);
  const path = join(root, "zz-last");
  await writeFile(path, "keep\n");
  const side = await attach(t, root);
  await side.pull();
  let wall = Date.now();
  t.mock.method(Date, "now", () => wall);
  const look = fs.lstatSync;
  const stamp = look(path, { bigint: true });
  let advance = true;
  t.mock.method(fs, "lstatSync", (file, ...rest) => {
    if (advance && file === join(root, "cloned/README")) {
      wall += 10_000;
      advance = false;
    }
    return file === path ? stamp : look(file, ...rest);
  });
  await side.pull();
  await writeFile(path, "next\n");
  await side.pull();
  assert.equal(side.fs.readFileSync(path, "utf8"), "next\n");
});

test("a one-hour clock rollback settles 1000 files without losing a real edit", async (t) => {
  const { root } = await fixture(t);
  const folder = join(root, "clock-back");
  await mkdir(folder);
  const original = Buffer.alloc(32, 0x41);
  const changed = Buffer.alloc(32, 0x42);
  const paths = Array.from({ length: 1_000 }, (_, i) => join(folder, `${i}`));
  for (const path of paths) await writeFile(path, original);

  let wall = Date.now() - 3_600_000;
  t.mock.method(Date, "now", () => wall);
  const open = files.open;
  let bytes = 0;
  t.mock.method(files, "open", async (path, flags, ...rest) => {
    const handle = await open(path, flags, ...rest);
    if (
      path.startsWith(`${folder}/`) &&
      (flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR)) === 0
    ) {
      const read = handle.read;
      handle.read = async (...args) => {
        const result = await read.apply(handle, args);
        bytes += result.bytesRead;
        return result;
      };
    }
    return handle;
  });
  const side = await attach(t, root, emptyComputer(), { watchedFoldersMax: 0 });
  await side.pull();
  assert.ok(bytes >= 32_000, "all real files were initially ingested");
  for (let pass = 0; pass < 9; pass++) {
    wall += 250;
    bytes = 0;
    await side.pull();
    assert.ok(bytes >= 32_000, "uncertain stamps still require a fenced read");
  }
  bytes = 0;
  for (let pass = 0; pass < 3; pass++) {
    wall += 250;
    await side.pull();
  }
  await lastSave(side);
  assert.equal(bytes, 0, "settled future ctimes cost no content bytes");
  for (const path of paths)
    assert.deepEqual(side.fs.readFileSync(path), original);

  await writeFile(paths[0], changed);
  bytes = 0;
  await lastSave(side);
  assert.deepEqual(side.fs.readFileSync(paths[0]), changed);
  assert.ok(bytes >= 32 && bytes <= 64, "only the real edit was content-read");
  wall += 250;
  bytes = 0;
  await lastSave(side);
  assert.equal(
    bytes,
    32,
    "the changed stamp starts its own uncertainty window",
  );
});

test("an unknown old stamp is read once, not again at every save", async (t) => {
  const { root } = await fixture(t);
  const path = join(root, "important/keep.txt");
  const now = Date.now();
  t.mock.method(Date, "now", () => now + 10_000);
  const side = await attach(t, root, emptyComputer(), { watchedFoldersMax: 0 });
  await side.pull();
  // An outgoing write cannot certify a disk stamp: it has not fenced it.
  side.fs.writeFileSync(path, "next\n");
  await side.push();
  const open = files.open;
  let reads = 0;
  t.mock.method(files, "open", (file, flags, ...rest) => {
    if (
      file === path &&
      (flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR)) === 0
    )
      reads++;
    return open(file, flags, ...rest);
  });
  await side.pull();
  assert.equal(side.fs.readFileSync(path, "utf8"), "next\n");
  assert.equal(reads, 1, "unknown is verified once");
  for (let save = 0; save < 3; save++) await side.pull();
  await lastSave(side);
  assert.equal(reads, 1, "settled files cost metadata, not content reads");
});

test(
  "failed filesystem writeback refuses the last save",
  {
    skip: process.platform !== "linux",
  },
  async (t) => {
    const { root } = await fixture(t);
    const side = await attach(t, root);
    await side.pull();
    t.mock.method(
      childProcess,
      "execFile",
      (command, args, options, callback) => {
        assert.equal(command, "sync");
        assert.deepEqual(args.slice(0, 2), ["-f", "--"]);
        assert.equal(fs.statSync(args[2]).dev, fs.statSync(root).dev);
        callback(
          Object.assign(new Error("writeback refused"), { code: "EIO" }),
        );
      },
    );
    await assert.rejects(side.shim.reconcileNow(), /writeback refused/u);
  },
);

/** A separate shipped daemon, not the in-process shim fixture. */
async function daemon(t, root) {
  const child = spawn(
    process.execPath,
    [
      process.env.SHIM_DAEMON_BUNDLE ??
        fileURLToPath(new URL("../dist/computerd.cjs", import.meta.url)),
    ],
    {
      env: {
        PATH: process.env.PATH ?? "",
        PORT: "0",
        MOUNT_POINT: root,
        FUSE_MOUNT: "shim",
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  const exited = once(child, "exit");
  let socket;
  t.after(async () => {
    socket?.terminate();
    child.kill("SIGTERM");
    await exited;
  });
  let errors = "";
  child.stderr.on("data", (chunk) => {
    errors += String(chunk);
  });
  let port;
  let output = "";
  for await (const chunk of child.stdout.iterator({ destroyOnReturn: false })) {
    output += String(chunk);
    const match = / listening on [^:]+:(\d+) .*backend=shim/u.exec(output);
    if (match !== null) {
      port = Number(match[1]);
      break;
    }
  }
  assert.ok(port, errors);
  socket = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  await once(socket, "open");
  const rpc = newWebSocketRpcSession(socket).sync;
  return {
    rpc,
    async stop() {
      socket.close();
      await once(socket, "close");
      child.kill("SIGTERM");
      await exited;
    },
  };
}

test(
  "the daemon's last save keeps SQLite edits with a restored mtime after stop",
  { timeout: hangLimitMs },
  async (t) => {
    const { root } = await fixture(t);
    const path = join(root, "rows.db");
    const writer = new DatabaseSync(path);
    t.after(() => writer.close());
    writer.exec(
      "CREATE TABLE rows (name TEXT); INSERT INTO rows VALUES ('first')",
    );
    await utimes(path, 1, 1);
    const running = await daemon(t, root);
    const { rpc } = running;
    const saved = emptyHostComputer();
    await vendor.pullOnce(saved.db, rpc);
    const before = await stat(path, { bigint: true });
    writer.exec("INSERT INTO rows VALUES ('second')");
    await utimes(path, 1, 1);
    const after = await stat(path, { bigint: true });
    assert.equal(after.size, before.size);
    assert.equal(after.mtimeNs, before.mtimeNs);
    // Even another full last-save walk must not silently reuse the first row.
    for (let save = 0; save < 3; save++)
      await vendor.pullOnce(saved.db, rpc, undefined, { flushOpenFiles: true });
    await running.stop();
    const copy = join(root, "saved.db");
    await writeFile(copy, saved.fs.readFileSync(path));
    const restored = new DatabaseSync(copy);
    try {
      assert.deepEqual(
        restored
          .prepare("SELECT name FROM rows ORDER BY rowid")
          .all()
          .map(({ name }) => name),
        ["first", "second"],
      );
    } finally {
      restored.close();
    }
  },
);

test(
  "a real daemon saves same-tick SQLite writes without a wait",
  { timeout: hangLimitMs * sqliteRepetitions },
  async (t) => {
    const { root, outside: away } = await fixture(t);
    const path = join(root, "rows.db");
    const copy = join(away, "rows.db");
    const writer = new DatabaseSync(path);
    t.after(() => writer.close());
    writer.exec("CREATE TABLE rows (name TEXT)");
    await writeFile(copy, await readFile(path));
    const outside = new DatabaseSync(copy);
    outside.exec("INSERT INTO rows VALUES ('from outside')");
    outside.close();
    const incoming = await readFile(copy);
    const running = await daemon(t, root);
    const saved = emptyHostComputer();
    await vendor.pullOnce(saved.db, running.rpc);
    const repetitions = sqliteRepetitions;
    let missed = 0;
    for (let run = 0; run < repetitions; run++) {
      saved.fs.writeFileSync(path, incoming);
      await vendor.pushOnce(saved.db, running.rpc);
      writer.exec("INSERT INTO rows VALUES ('from the open program')");
      const after = fs.statSync(path, { bigint: true });
      assert.equal(after.size, BigInt(incoming.byteLength));
      // Nothing waits for a tick or retries an individual save.
      await vendor.pullOnce(saved.db, running.rpc, undefined, {
        flushOpenFiles: true,
      });
      await writeFile(copy, saved.fs.readFileSync(path));
      const restored = new DatabaseSync(copy);
      try {
        const rows = restored
          .prepare("SELECT name FROM rows ORDER BY rowid")
          .all()
          .map(({ name }) => name);
        if (rows.length !== 2 || rows[1] !== "from the open program") missed++;
      } finally {
        restored.close();
      }
    }
    await running.stop();
    t.diagnostic(JSON.stringify({ repetitions, missed }));
    assert.equal(
      missed,
      0,
      "a save must include the program's row, also within one tick",
    );
  },
);

/** Keep a real shared mapping writable, without msync or closing it. */
async function mappedWriter(t, path) {
  const writer = spawn(
    "python3",
    [
      "-u",
      "-c",
      `
import mmap, sys, time
with open(sys.argv[1], "r+b") as f:
    m = mmap.mmap(f.fileno(), 0)
    m[0] = 65
    print("ready", flush=True)
    for line in sys.stdin:
        time.sleep(0.025)
        m[0] = ord(line[0])
        print("written", flush=True)
`,
      path,
    ],
    { stdio: ["pipe", "pipe", "pipe"] },
  );
  const exited = once(writer, "exit");
  const lines = createInterface({ input: writer.stdout });
  const output = lines[Symbol.asyncIterator]();
  t.after(async () => {
    lines.close();
    writer.kill("SIGTERM");
    await exited;
  });
  assert.equal((await output.next()).value, "ready");
  return async (letter) => {
    writer.stdin.write(`${letter}\n`);
    assert.equal((await output.next()).value, "written");
  };
}

test(
  "writeback exposes real mmap writes to periodic and last-save stamp checks",
  {
    skip: process.platform !== "linux",
    timeout: hangLimitMs,
  },
  async (t) => {
    const { root } = await fixture(t);
    const path = join(root, "mapped.bin");
    await writeFile(path, Buffer.alloc(4096, "A"));
    const write = await mappedWriter(t, path);
    const side = await attach(t, root, emptyComputer(), {
      watchedFoldersMax: 0,
    });
    await side.pull();
    const wall = Date.now() + 10_000;
    t.mock.method(Date, "now", () => wall);
    await side.pull(); // Certify a settled stamp, not merely a fresh-file read.
    let reads = 0;
    const open = files.open;
    t.mock.method(files, "open", (file, ...args) => {
      if (file === path) reads++;
      return open(file, ...args);
    });
    await side.pull();
    assert.equal(
      reads,
      0,
      "a certified stamp skips content before the real mmap write",
    );
    const before = await stat(path, { bigint: true });
    await write("B");
    assert.equal(sameStamp(before, await stat(path, { bigint: true })), false);
    let now = performance.now() + 60_001;
    t.mock.method(performance, "now", () => now);
    await side.pull();
    assert.equal(side.fs.readFileSync(path)[0], 66);
    const beforeLast = await stat(path, { bigint: true });
    await write("C");
    assert.equal(
      sameStamp(beforeLast, await stat(path, { bigint: true })),
      false,
    );
    now++;
    await lastSave(side);
    assert.equal(side.fs.readFileSync(path)[0], 67);
  },
);

test(
  "tmpfs mapped writes remain a documented limit despite a successful fence",
  {
    skip: process.platform !== "linux",
    timeout: hangLimitMs,
  },
  async (t) => {
    let volume;
    try {
      volume = await files.statfs("/dev/shm");
    } catch (error) {
      if (!["ENOENT", "EACCES", "EPERM"].includes(error.code)) throw error;
      return t.skip(`tmpfs test volume unavailable: ${error.code}`);
    }
    if (volume?.type !== 0x01021994)
      return t.skip("no accessible tmpfs test volume");
    const root = await mkdtemp("/dev/shm/computerd-stamp-limit-");
    t.after(() => rm(root, { recursive: true, force: true }));
    const path = join(root, "mapped.bin");
    await writeFile(path, Buffer.alloc(4096, "A"));
    const write = await mappedWriter(t, path);
    const initial = await stat(path, { bigint: true });
    await new WritebackPass().fence(path, initial.dev);
    const before = await stat(path, { bigint: true });
    await write("B");
    const after = await stat(path, { bigint: true });
    assert.equal((await readFile(path))[0], 66);
    assert.equal(
      sameStamp(before, after),
      true,
      "tmpfs does not get ext4's mapped-page re-protection; this is not a repaired case",
    );
  },
);

test(
  "a file whose write fails after it began gets its old bytes back",
  fullDiskTest,
  async (t) => {
    const { root } = await fixture(t);
    storeInMemory(t);
    t.mock.method(console, "error", () => undefined);
    t.mock.method(console, "warn", () => undefined);
    const file = join(root, "important/keep.txt");
    const old = Buffer.alloc(90_000, "old ");
    await writeFile(file, old);
    const side = await attach(t, root);
    await side.pull();
    // The 60,000 more bytes fit in a file of their own, but not at its end.
    const edit = Buffer.alloc(150_000, "edit ");
    side.fs.writeFileSync(file, edit);
    const free = fullDisk(t);
    await side.push();
    assert.deepEqual(await readFile(file), old);
    assert.deepEqual((await side.pull()).unplacedFiles, {
      paths: [file],
      total: 1,
    });
    assert.deepEqual(side.fs.readFileSync(file), edit);
    free();
    assert.equal("unplacedFiles" in (await side.pull()), false);
    assert.deepEqual(await readFile(file), edit);
    // A shorter version leaves nothing of the longer one behind.
    side.fs.writeFileSync(file, "short\n");
    await side.push();
    assert.equal(await text(file), "short\n");
  },
);

test("a file that could not be put back is never taken for an edit", async (t) => {
  const { root } = await fixture(t);
  t.mock.method(console, "error", () => undefined);
  t.mock.method(console, "warn", () => undefined);
  const file = join(root, "important/keep.txt");
  const old = Buffer.alloc(90_000, "old ");
  const edit = Buffer.alloc(90_000, "edit ");
  await writeFile(file, old);
  const side = await attach(t, root);
  await side.pull();
  side.fs.writeFileSync(file, edit);

  // The disk takes half of the edit, and then nothing more.
  let broken = true;
  const open = files.open;
  t.mock.method(files, "open", async (path, ...rest) => {
    const handle = await open(path, ...rest);
    if (path !== file || !broken) return handle;
    const write = handle.write.bind(handle);
    handle.write = async (bytes, from, length, at) => {
      if (length !== 90_000) throw new Error("The disk is broken");
      return write(bytes, from, length / 2, at);
    };
    handle.truncate = () => Promise.reject(new Error("The disk is broken"));
    return handle;
  });
  await side.push();
  const mixture = await readFile(file);
  assert.notDeepEqual(mixture, old);
  assert.notDeepEqual(mixture, edit);
  for (const save of ["first", "second"]) {
    const { unplacedFiles } = await side.pull();
    assert.deepEqual(unplacedFiles, { paths: [file], total: 1 }, save);
    assert.deepEqual(side.fs.readFileSync(file), edit, save);
  }
  broken = false;
  assert.equal("unplacedFiles" in (await side.pull()), false);
  assert.deepEqual(await readFile(file), edit);
});

for (const closed of ["important", "."])
  test(
    `a file is written although ${closed === "." ? "the shared folder's root" : "its own folder"} takes no new files`,
    { skip: process.getuid?.() === 0 },
    async (t) => {
      const { root } = await fixture(t);
      const side = await attach(t, root);
      await side.pull();
      await chmod(join(root, closed), 0o555);
      side.fs.writeFileSync(`${root}/important/keep.txt`, "a longer line\n");
      await side.push();
      await chmod(join(root, closed), 0o755);
      assert.equal(
        await text(join(root, "important/keep.txt")),
        "a longer line\n",
      );
    },
  );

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

for (const operation of ["push", "pull"]) {
  test(`a cancelled ${operation} over WebSocket RPC does not block the next sync`, async (t) => {
    const { db } = await createNodeVirtualFileSystem();
    const host = emptyComputer();
    if (operation === "push") host.fs.writeFileSync("/draft", "kept");
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    let first = true;
    const pause = async () => {
      if (!first) return;
      first = false;
      entered.resolve();
      await release.promise;
    };
    const remote = createSyncServer(
      db,
      operation === "push" ? { afterApply: pause } : { beforeFetch: pause },
    );
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    t.after(async () => {
      release.resolve();
      for (const socket of server.clients) socket.terminate();
      await new Promise((resolve) => server.close(resolve));
    });
    server.on("connection", (socket) => acceptWebSocketSession(socket, remote));
    await once(server, "listening");
    const socket = new WebSocket(`ws://127.0.0.1:${server.address().port}`);
    t.after(() => socket.terminate());
    await once(socket, "open");
    const rpc = newWebSocketRpcSession(socket);
    t.after(() => rpc[Symbol.dispose]());
    const controller = new globalThis.AbortController();
    const sync = operation === "push" ? pushOnce : pullOnce;
    const pending = sync(host.db, rpc, "saving", { signal: controller.signal });
    await entered.promise;
    const reason = new Error("saving files timed out after 30s");
    controller.abort(reason);
    await assert.rejects(pending, (cause) => cause === reason);
    await sync(host.db, rpc, "saving");
    release.resolve();
    assert.equal(first, false);
    if (operation === "push") {
      const restored = emptyComputer();
      await pullOnce(restored.db, createSyncServer(db));
      assert.equal(restored.fs.readFileSync("/draft", "utf8"), "kept");
    }
  });
}

for (const [driver, push, pull, makeHost, watermark] of [
  ["daemon", pushOnce, pullOnce, emptyComputer, readWatermark],
  [
    "host",
    vendor.pushOnce,
    vendor.pullOnce,
    emptyHostComputer,
    vendor.readWatermark,
  ],
]) {
  test(
    `aborting the ${driver} push entry stream cannot overwrite newer guest files after a pull`,
    { timeout: 30_000 },
    async (t) => {
      const { db, vfs } = await createNodeVirtualFileSystem();
      const host = makeHost();
      host.fs.writeFileSync("/draft", "OLD");
      for (let i = 0; i < 12_000; i++)
        host.fs.writeFileSync(`/file-${i}`, "OLD");
      const entered = Promise.withResolvers();
      const release = Promise.withResolvers();
      const finished = Promise.withResolvers();
      const remote = createSyncServer(db);
      class DelayedPush extends RpcTarget {
        async push(input) {
          entered.resolve();
          await release.promise;
          try {
            return await remote.push(input);
          } finally {
            finished.resolve();
          }
        }
        fetchChanges(input) {
          return remote.fetchChanges(input);
        }
        hasObjects(hashes) {
          return remote.hasObjects(hashes);
        }
        fetchObjects(hashes) {
          return remote.fetchObjects(hashes);
        }
        pushObjects(objects) {
          return remote.pushObjects(objects);
        }
        watermarks() {
          return remote.watermarks();
        }
        readEntry(path) {
          return remote.readEntry(path);
        }
      }
      const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
      t.after(async () => {
        release.resolve();
        for (const socket of server.clients) socket.terminate();
        await new Promise((resolve) => server.close(resolve));
      });
      server.on("connection", (socket) =>
        acceptWebSocketSession(socket, new DelayedPush()),
      );
      await once(server, "listening");
      const socket = new WebSocket(`ws://127.0.0.1:${server.address().port}`);
      t.after(() => socket.terminate());
      await once(socket, "open");
      const rpc = newWebSocketRpcSession(socket);
      t.after(() => rpc[Symbol.dispose]());
      const controller = new globalThis.AbortController();
      const pending = push(host.db, rpc, "saving", {
        signal: controller.signal,
      });
      await entered.promise;
      const reason = new Error("saving files timed out after 30s");
      controller.abort(reason);
      await assert.rejects(pending, (cause) => cause === reason);
      assert.equal(watermark(host.db, "pushRev", "saving"), 0);
      vfs.writeFileSync("/draft", "NEW");
      await pull(host.db, rpc, "saving");
      assert.equal(host.fs.readFileSync("/draft", "utf8"), "NEW");
      release.resolve();
      await finished.promise;
      await pull(host.db, rpc, "saving");
      assert.equal(
        vfs.readFileSync("/draft", "utf8"),
        "NEW",
        "an abandoned push must not apply its old entry stream",
      );
      assert.equal(
        host.fs.readFileSync("/draft", "utf8"),
        "NEW",
        "a later pull must not revert files to the abandoned push",
      );
      assert.equal(watermark(host.db, "pushRev", "saving"), 0);
    },
  );
}

// Not deepEqual for large files: to report a difference it compares two buffers
// byte by byte in memory, and takes many gigabytes before it fails.
function assertSameBytes(actual, expected) {
  assert.equal(actual.byteLength, expected.byteLength);
  assert.ok(Buffer.from(actual).equals(expected), "the bytes differ");
}

/** Let the store grow by this much, as a disk with so little room does. */
function leaveRoom(db, bytes) {
  const pages = db.scalar("PRAGMA page_count");
  const size = db.scalar("PRAGMA page_size");
  db.run(`PRAGMA max_page_count = ${pages + Math.ceil(bytes / size)}`);
}

test(
  "a large project stays out of memory, in a file nobody else can open",
  { skip: process.platform !== "linux" },
  async (t) => {
    const { root } = await fixture(t);
    const side = await attach(t, root);
    const before = process.memoryUsage.rss();
    for (let i = 0; i < 200; i++)
      side.vfs.writeFileSync(join(root, `f${i}`), randomBytes(1_048_576));
    const used = process.memoryUsage.rss() - before;
    assert.ok(used < 150 * 1_048_576, `${used} bytes for 200 MB of files`);
    const open = spawnSync(
      "find",
      [`/proc/${process.pid}/fd`, "-lname", "*computerd-store-*"],
      { encoding: "utf8" },
    );
    const stores = [];
    for (const fd of open.stdout.split("\n").filter(Boolean)) {
      const { mode, nlink, size } = await stat(fd);
      if (size > 200 * 1_048_576)
        stores.push([await readlink(fd), mode & 0o777, nlink]);
    }
    assert.equal(stores.length, 1);
    const [[path, mode, names]] = stores;
    assert.equal(names, 0, "no path leads to it, so it ends with the daemon");
    assert.equal(mode, 0o600);
    assert.equal(path.startsWith(root), false);
  },
);

test("a full disk fails the save of what did not fit, and only that", async (t) => {
  t.mock.method(console, "error", () => undefined);
  const { root } = await fixture(t);
  const side = await attach(t, root);
  const report = join(root, "important/report.bin");
  await writeFile(report, "first version\n");
  await side.pull();

  leaveRoom(side.vfs.provider.db, 262_144);
  await writeFile(report, randomBytes(4_194_304));
  await writeFile(join(root, "important/keep.txt"), "kept again\n");
  for (let save = 0; save < 2; save++)
    assert.deepEqual((await side.pull()).unsavedFiles, {
      paths: [report],
      total: 1,
      failed: 1,
    });
  assert.equal(side.fs.readFileSync(report, "utf8"), "first version\n");
  assert.equal(
    side.fs.readFileSync(join(root, "important/keep.txt"), "utf8"),
    "kept again\n",
  );

  // Room again: the next save takes it.
  leaveRoom(side.vfs.provider.db, 67_108_864);
  assert.equal("unsavedFiles" in (await side.pull()), false);
  assertSameBytes(side.fs.readFileSync(report), await readFile(report));
});

test("a push that does not fit is refused whole, and names the cause", async (t) => {
  const { root } = await fixture(t);
  const side = await attach(t, root);
  await side.pull();
  leaveRoom(side.vfs.provider.db, 262_144);
  side.fs.writeFileSync(
    join(root, "important/keep.txt"),
    "from the Computer\n",
  );
  side.fs.writeFileSync(join(root, "large.bin"), randomBytes(4_194_304));
  await assert.rejects(side.push(), /database or disk is full/u);
  await importantIsWhole(root);
  assert.equal(existsSync(join(root, "large.bin")), false);

  leaveRoom(side.vfs.provider.db, 67_108_864);
  await side.push();
  assert.equal(
    await text(join(root, "important/keep.txt")),
    "from the Computer\n",
  );
  assert.equal((await stat(join(root, "large.bin"))).size, 4_194_304);
});

/** A folder on a small disk of its own, for one program. */
const onSmallDisk = (disk, program) =>
  spawnSync(
    "unshare",
    [
      "--user",
      "--map-root-user",
      "--mount",
      "sh",
      "-c",
      'mount -t tmpfs -o size=24m small "$1" && shift && exec "$@"',
      "sh",
      disk,
      ...program,
    ],
    { encoding: "utf8" },
  );

test(
  "a push that a really full disk refuses leaves every file as it was",
  { skip: process.platform !== "linux" },
  async (t) => {
    const { root } = await fixture(t);
    const run = onSmallDisk(root, [
      process.execPath,
      "--no-warnings",
      fileURLToPath(new URL("full-disk.fixture.mjs", import.meta.url)),
      fixturePath,
      vendorPath,
      root,
    ]);
    assert.equal(run.status, 0, run.error?.message ?? run.stderr);
    const results = JSON.parse(run.stdout);
    const refused = results.filter((result) => "refused" in result);
    assert.ok(refused.length > 0, "the disk must have refused some push");
    for (const { refused: cause, untouched } of refused) {
      assert.match(cause, /database or disk is full/u);
      assert.equal(untouched, true);
    }
    for (const { arrived, integrity } of results)
      assert.deepEqual([arrived, integrity], [true, "ok"]);
  },
);

test("a file that is rewritten all day does not fill the disk", () => {
  const db = openStore();
  const fs = new SQLiteWorkspaceProvider(db);
  const clear = clearOldVersions(db);
  const stored = () => db.scalar("SELECT COUNT(*) FROM vfs_blobs");
  const started = Date.now();
  fs.writeFileSync("/bundle.js", randomBytes(1_048_576));
  const one = stored();
  for (let i = 0; i < 5; i++)
    fs.writeFileSync("/bundle.js", randomBytes(1_048_576));
  const latest = fs.readFileSync("/bundle.js");
  clear(started);
  assert.equal(stored(), one * 6, "a version that a save may be reading stays");
  clear(started + 65 * 60_000);
  assert.equal(stored(), one);
  assertSameBytes(fs.readFileSync("/bundle.js"), latest);
});

// --- files by their chunks ---------------------------------------------------

/** The unsaved report of a last save, which also asks for open files. */
const lastSave = async (side) =>
  (await pullOnce(side.db, side.rpc, undefined, { flushOpenFiles: true }))
    .unsavedFiles;

/** Run `during` once, after the daemon's first read of `file`. */
function duringRead(t, file, during) {
  const open = files.open;
  let waiting = true;
  t.mock.method(files, "open", async (path, ...rest) => {
    const handle = await open(path, ...rest);
    if (path !== file) return handle;
    const read = handle.read.bind(handle);
    handle.read = async (...args) => {
      const result = await read(...args);
      if (waiting) {
        waiting = false;
        await during();
      }
      return result;
    };
    return handle;
  });
}

for (const [how, during, kept] of [
  ["is cut short", (file) => truncate(file, 700_000), 700_000],
  ["is renamed", (file) => rename(file, `${file}.done`), 1_500_000],
  ["is deleted", (file) => rm(file), 1_500_000],
])
  test(`a file that ${how} while it is read is saved as far as it was read`, async (t) => {
    const { root } = await fixture(t);
    const side = await attach(t, root);
    await side.pull();
    const file = join(root, "important/download.part");
    const bytes = randomBytes(1_500_000);
    await writeFile(file, bytes);
    duringRead(t, file, () => during(file));
    const { unsavedFiles } = await side.shim.reconcileNow();
    assert.equal(unsavedFiles.total, 0);
    assertSameBytes(side.vfs.readFileSync(file), bytes.subarray(0, kept));
  });

test("a file whose size reads 0 at the open is read to its end", async (t) => {
  const { root } = await fixture(t);
  const side = await attach(t, root);
  await side.pull();
  const file = join(root, "important/status");
  const bytes = randomBytes(1_300_000);
  await writeFile(file, bytes);
  const open = files.open;
  t.mock.method(files, "open", async (path, ...rest) => {
    const handle = await open(path, ...rest);
    if (path !== file) return handle;
    const stat = handle.stat.bind(handle);
    handle.stat = async () => Object.assign(await stat(), { size: 0 });
    return handle;
  });
  const { unsavedFiles } = await side.shim.reconcileNow();
  assert.equal(unsavedFiles.total, 0);
  assertSameBytes(side.vfs.readFileSync(file), bytes);
});

test("a file that grew past the limit after the walk looked is reported", async (t) => {
  const { root } = await fixture(t);
  t.mock.method(console, "error", () => undefined);
  const side = await attach(t, root);
  await side.pull();
  const file = join(root, "important/grown.raw");
  await writeFile(file, "small at the look");
  const open = files.open;
  t.mock.method(files, "open", async (path, ...rest) => {
    if (path === file) await truncate(file, 2 ** 31);
    return open(path, ...rest);
  });
  assert.deepEqual(await lastSave(side), { paths: [file], total: 1 });
  assert.equal(side.fs.existsSync(file), false);
});

test("a file that did not fit leaves its room to the files after it", async (t) => {
  t.mock.method(console, "error", () => undefined);
  const { root } = await fixture(t);
  const side = await attach(t, root);
  await side.pull();
  const { db } = side.vfs.provider;
  const big = join(root, "important/a-download.bin");
  const next = join(root, "important/b-next.bin");
  const pages = db.scalar("PRAGMA page_count");
  // Room for two chunks of the large file, not for all of it.
  leaveRoom(db, 1_600_000);
  await writeFile(big, randomBytes(4_194_304));
  await writeFile(next, randomBytes(1_048_576));
  assert.deepEqual(await lastSave(side), { paths: [big], total: 1, failed: 1 });
  assertSameBytes(side.fs.readFileSync(next), await readFile(next));
  // Nothing of the large file stays in the store.
  const held = db.scalar("PRAGMA page_count") - pages;
  assert.ok(held * db.scalar("PRAGMA page_size") < 1_400_000, `${held} pages`);
});

test("a file of several chunks is saved and restored byte for byte", async (t) => {
  const { root } = await fixture(t);
  const file = join(root, "important/photo.raw");
  const bytes = randomBytes(1_300_000);
  await writeFile(file, bytes);
  const computer = await createNodeVirtualFileSystem();
  const first = await mountShim({ vfs: computer.vfs, mountPoint: root });
  await first.reconcileNow();
  await first.unmount();
  assertSameBytes(computer.vfs.readFileSync(file), bytes);
  await rm(file);
  const woken = await mountShim({ vfs: computer.vfs, mountPoint: root });
  await woken.unmount();
  assertSameBytes(await readFile(file), bytes);
});

test("saving and restoring a large file does not load it into memory", async (t) => {
  const work = await mkdtemp(join(tmpdir(), "computerd-memory-"));
  t.after(() => rm(work, { recursive: true, force: true }));
  const fixtureFile = fileURLToPath(
    new URL("memory-bound.fixture.mjs", import.meta.url),
  );
  const { status, stdout, stderr } = spawnSync(
    process.execPath,
    [fixtureFile, fixturePath, work, "384"],
    { encoding: "utf8", timeout: 120_000 },
  );
  assert.equal(status, 0, stderr);
  const { grownMiB, ...kept } = JSON.parse(stdout.trim().split("\n").at(-1));
  assert.deepEqual(kept, {
    sameContent: true,
    changedContent: true,
    restored: true,
  });
  // One copy of the file in memory would be 384 MiB.
  assert.ok(grownMiB < 384, `memory rose ${grownMiB} MiB`);
});

test(
  "a failed large save and clearing old versions stay out of memory",
  { skip: process.platform !== "linux" },
  async (t) => {
    const work = await mkdtemp(join(tmpdir(), "computerd-store-memory-"));
    t.after(() => rm(work, { recursive: true, force: true }));
    const fixtureFile = fileURLToPath(
      new URL("store-memory.fixture.mjs", import.meta.url),
    );
    const { status, stdout, stderr } = spawnSync(
      process.execPath,
      [fixtureFile, fixturePath, work, "384"],
      { encoding: "utf8", timeout: 120_000 },
    );
    assert.equal(status, 0, stderr);
    const { failedMiB, clearedMiB, ...kept } = JSON.parse(
      stdout.trim().split("\n").at(-1),
    );
    assert.deepEqual(kept, { failed: 1, roomReturned: true, oldCleared: true });
    // Less than one copy of the 384 MiB file.
    assert.ok(failedMiB < 256, `the failed save took ${failedMiB} MiB`);
    // Clearing moves no page, so it holds next to nothing.
    assert.ok(clearedMiB < 96, `clearing took ${clearedMiB} MiB`);
  },
);

test("initial restore leaves unasked disk work until its first peer flush", async (t) => {
  const { root } = await fixture(t);
  const checks = countChecks(t, root);
  let fences = 0;
  const execute = childProcess.execFile;
  t.mock.method(
    childProcess,
    "execFile",
    (command, args, options, callback) => {
      assert.equal(command, "sync");
      assert.deepEqual(args.slice(0, 2), ["-f", "--"]);
      fences++;
      return execute("sync", ["-f", "--", root], options, callback);
    },
  );
  const side = await attach(t, root, emptyComputer(), {
    initialRestore: true,
    pollIntervalMs: 5,
  });
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(fences, 0, "no syncfs before the first peer flush");
  assert.equal(
    checks(),
    0,
    "no walk or filesystem fence while the first restore waits",
  );
  side.vfs.writeFileSync(join(root, "restored"), "from the store\n");
  await side.shim.flush();
  assert.equal(await text(join(root, "restored")), "from the store\n");
});

test("an incoming batch does not read back the unchanged file its predecessor placed", async (t) => {
  const { root } = await fixture(t);
  const side = await attach(t, root, emptyComputer(), { initialRestore: true });
  const file = join(root, "restored");
  side.vfs.writeFileSync(file, Buffer.alloc(1024 * 1024, 37));
  await side.shim.flush();
  const open = files.open;
  let bytes = 0;
  t.mock.method(files, "open", async (path, ...args) => {
    const handle = await open(path, ...args);
    if (path === file) {
      const read = handle.read;
      handle.read = async (...rest) => {
        const result = await read.apply(handle, rest);
        bytes += result.bytesRead;
        return result;
      };
    }
    return handle;
  });
  await side.shim.reconcileNow({ commandRanAt: 0, deferOutgoing: true });
  assert.equal(
    bytes,
    0,
    "incoming work does not pay for its predecessor's read-back",
  );
  await side.shim.reconcileNow();
  assert.equal(
    bytes,
    1024 * 1024,
    "a requested final save still verifies uncertain bytes",
  );
});

test("outgoing verification does not hold a later incoming file behind its read", async (t) => {
  const { root } = await fixture(t);
  const side = await attach(t, root, emptyComputer(), { initialRestore: true });
  const file = join(root, "restored");
  side.vfs.writeFileSync(file, Buffer.alloc(1024 * 1024, 37));
  await side.shim.flush();
  const open = files.open;
  let started = false;
  let release;
  const held = new Promise((resolve) => {
    release = resolve;
  });
  t.mock.method(files, "open", async (path, ...args) => {
    const handle = await open(path, ...args);
    if (path === file) {
      const read = handle.read;
      handle.read = async (...rest) => {
        started = true;
        await held;
        return await read.apply(handle, rest);
      };
    }
    return handle;
  });
  const actualNow = Date.now;
  t.mock.method(Date, "now", () => actualNow() + 3000);
  try {
    await until("the outgoing verification to start", () => started);
    side.vfs.writeFileSync(join(root, "later"), "next incoming file\n");
    let placed = false;
    const incoming = side.shim.flush().then(() => {
      placed = true;
    });
    await until("incoming placement while the old read is held", () => placed);
    assert.equal(await text(join(root, "later")), "next incoming file\n");
    await incoming;
  } finally {
    release();
  }
});

test("a first-second program rewrite of restored bytes is saved even with the whole stamp unchanged", async (t) => {
  const { root } = await fixture(t);
  const side = await attach(t, root, emptyComputer(), { initialRestore: true });
  const path = join(root, "restored");
  side.vfs.writeFileSync(path, "from store\n");
  await side.shim.flush();
  const look = fs.lstatSync;
  const stamp = look(path, { bigint: true });
  const asyncLook = files.lstat;
  t.mock.method(fs, "lstatSync", (file, ...rest) =>
    file === path ? stamp : look(file, ...rest),
  );
  t.mock.method(files, "lstat", (file, ...rest) =>
    file === path ? Promise.resolve(stamp) : asyncLook(file, ...rest),
  );
  await writeFile(path, "a program!\n");
  const actualNow = Date.now;
  t.mock.method(Date, "now", () => actualNow() + 1000);
  await side.shim.reconcileNow();
  assert.equal(side.vfs.readFileSync(path, "utf8"), "a program!\n");
});

test("one unreadable outgoing file does not retry or hold every later verification", async (t) => {
  const { root } = await fixture(t);
  const side = await attach(t, root, emptyComputer(), { initialRestore: true });
  const bad = join(root, "a-unreadable"),
    good = join(root, "z-good");
  side.vfs.writeFileSync(bad, "bad\n");
  await side.shim.flush();
  side.vfs.writeFileSync(good, "good\n");
  await side.shim.flush();
  await new Promise((resolve) => setTimeout(resolve, 300));
  const look = files.lstat;
  let failures = 0;
  t.mock.method(files, "lstat", (path, ...args) => {
    if (path === bad) {
      failures++;
      return Promise.reject(
        Object.assign(new Error("unreadable"), { code: "EACCES" }),
      );
    }
    return look(path, ...args);
  });
  const open = files.open;
  let goodBytes = 0;
  t.mock.method(files, "open", async (path, ...args) => {
    const handle = await open(path, ...args);
    if (path === good) {
      const read = handle.read;
      handle.read = async (...rest) => {
        const result = await read.apply(handle, rest);
        goodBytes += result.bytesRead;
        return result;
      };
    }
    return handle;
  });
  const actualNow = Date.now;
  t.mock.method(Date, "now", () => actualNow() + 3000);
  await until(
    "the later readable outgoing file to be verified",
    () => goodBytes === 5,
  );
  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.equal(
    failures,
    1,
    "the failed entry is uncertain, not retried at 4 Hz",
  );
  assert.equal(goodBytes, 5);
});

test("an empty Computer with no push proves reports at its first save", async (t) => {
  const { root } = await fixture(t);
  await rm(root, { recursive: true });
  await mkdir(root);
  const checks = countChecks(t, root);
  const side = await attach(t, root, emptyComputer(), { initialRestore: true });
  await side.pull();
  const before = checks();
  assert.ok(before > 0);
  await side.pull();
  assert.equal(
    checks(),
    before,
    "the second save does not walk the empty tree",
  );
});

test("a first flush with an unplaced file still ends initial restore", async (t) => {
  const { root } = await fixture(t);
  const file = join(root, "unplaced");
  await writeFile(file, "previous\n");
  const checks = countChecks(t, root);
  const side = await attach(t, root, emptyComputer(), {
    initialRestore: true,
    pollIntervalMs: 20,
  });
  side.vfs.writeFileSync(file, "incoming\n");
  const open = files.open;
  t.mock.method(files, "open", (path, flags, ...rest) => {
    if (path === file && flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR))
      return Promise.reject(
        Object.assign(new Error("full"), { code: "ENOSPC" }),
      );
    return open(path, flags, ...rest);
  });
  await assert.rejects(side.shim.flush(), /full/u);
  const before = checks();
  await until(
    "disk checking to resume after the failed initial flush",
    () => checks() > before,
  );
  assert.equal((await side.shim.reconcileNow()).unplacedFiles.total, 1);
});

test("outgoing verification uses asynchronous metadata on another device", async (t) => {
  const { root } = await fixture(t);
  const file = join(root, "mounted-file");
  const look = files.lstat;
  t.mock.method(files, "lstat", async (path, ...args) => {
    const value = await look(path, ...args);
    if (path === file && args[0]?.bigint === true) value.dev += 1n;
    return value;
  });
  const side = await attach(t, root, emptyComputer(), { initialRestore: true });
  side.vfs.writeFileSync(file, "mounted\n");
  await side.shim.flush();
  const syncLook = fs.lstatSync;
  let syncCalls = 0,
    bytes = 0;
  t.mock.method(fs, "lstatSync", (path, ...args) => {
    if (path === file) {
      syncCalls++;
      throw Object.assign(new Error("a mounted device must not block Node"), {
        code: "EIO",
      });
    }
    return syncLook(path, ...args);
  });
  const open = files.open;
  t.mock.method(files, "open", async (path, ...args) => {
    const handle = await open(path, ...args);
    if (path === file) {
      const read = handle.read;
      handle.read = async (...rest) => {
        const result = await read.apply(handle, rest);
        bytes += result.bytesRead;
        return result;
      };
    }
    return handle;
  });
  const actualNow = Date.now;
  t.mock.method(Date, "now", () => actualNow() + 3000);
  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.equal(syncCalls, 0, "neither verifier stat may block the event loop");
  await until(
    "the mounted outgoing content to be verified asynchronously",
    () => bytes === 8,
  );
});

test("a fetch before restore batches does not make outgoing bytes read back", async (t) => {
  const { root } = await fixture(t);
  await rm(root, { recursive: true });
  await mkdir(root);
  const side = await attach(t, root, emptyComputer(), {
    initialRestore: true,
    pollIntervalMs: 5,
  });
  await side.pull();
  const open = files.open;
  let bytes = 0;
  t.mock.method(files, "open", async (path, ...args) => {
    const handle = await open(path, ...args);
    if (String(path).startsWith(root + "/restored-")) {
      const read = handle.read;
      handle.read = async (...rest) => {
        const result = await read.apply(handle, rest);
        bytes += result.bytesRead;
        return result;
      };
    }
    return handle;
  });
  side.fs.mkdirSync(root, { recursive: true });
  for (let batch = 0; batch < 4; batch++) {
    side.fs.writeFileSync(
      join(root, "restored-" + batch),
      Buffer.alloc(1048576, 37),
    );
    await side.push();
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(
    bytes,
    0,
    "an early fetch does not re-enable content walks over our writes",
  );
});
