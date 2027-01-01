import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import test, { after } from "node:test";
import { fileURLToPath, URL } from "node:url";
import { newWebSocketRpcSession } from "@fungi.computer/capnweb";
import { WebSocket } from "ws";
import { build } from "esbuild";
import { bundleComputerd } from "../scripts/bundle.mjs";
import { hangLimitMs } from "../../../tooling/repository/scripts/test-limits.mjs";

// Workspace restores use the hosted driver's graph, not the daemon's different
// DOFS origin tracking. Reuse its ordinary producer and real SQLite provider.
const packageRoot = fileURLToPath(new URL("..", import.meta.url));
const vendorRoot = fileURLToPath(
  new URL("../../../forks/cloudflare-computer/vendor/", import.meta.url),
);
await mkdir(join(packageRoot, ".botanical"), { recursive: true });
const fixture = await mkdtemp(join(packageRoot, ".botanical/restore-peer-"));
after(() => rm(fixture, { recursive: true, force: true }));
// Build the actual CLI with its maintained composition policy. A stale dist
// from another head must never turn this regression green.
const daemonBundle =
  process.env.SHIM_DAEMON_BUNDLE ?? join(fixture, "computerd.cjs");
if (process.env.SHIM_DAEMON_BUNDLE === undefined)
  await bundleComputerd({
    entryPoints: [join(packageRoot, "upstream/computerd/src/cli/computerd.ts")],
    outfile: daemonBundle,
  });
const peerBundle = join(fixture, "peer.cjs");
await build({
  stdin: {
    contents: [
      'export { Database, initializeSchema, SQLiteWorkspaceProvider } from "@cloudflare/dofs";',
      'export { SQLiteTestStorage } from "@cloudflare/dofs/testing";',
      'export { pushOnce } from "' + vendorRoot + 'rpc/src/sync-driver.ts";',
    ].join("\n"),
    resolveDir: packageRoot,
    sourcefile: "restore-peer.ts",
    loader: "ts",
  },
  outfile: peerBundle,
  bundle: true,
  platform: "node",
  format: "cjs",
  alias: {
    "@cloudflare/dofs/testing": join(vendorRoot, "dofs/src/testing.ts"),
    "@cloudflare/dofs": join(vendorRoot, "dofs/src/index.ts"),
  },
});
const {
  Database,
  initializeSchema,
  SQLiteWorkspaceProvider,
  SQLiteTestStorage,
  pushOnce,
} = createRequire(import.meta.url)(peerBundle);

async function counts(child, message = "restore-work-counts") {
  const response = once(child, "message");
  child.send(message);
  const [value] = await response;
  return value;
}

async function lastSave(sync) {
  const snapshot = await sync.fetchChanges({
    after: { rev: 0, path: null },
    flushOpenFiles: true,
  });
  try {
    for await (const entry of snapshot.stream)
      assert.ok(entry.path.startsWith("/"));
    assert.equal(snapshot.unsavedFiles?.total ?? 0, 0);
    assert.equal(snapshot.unplacedFiles?.total ?? 0, 0);
  } finally {
    snapshot[Symbol.dispose]?.();
  }
}

async function verifyFile(path, size, marker) {
  const file = await open(path, "r");
  try {
    assert.equal((await file.stat()).size, size);
    const buffer = Buffer.alloc(Math.min(size, 64 * 1024));
    const expected = Buffer.alloc(buffer.length, marker);
    let position = 0;
    while (position < size) {
      const length = Math.min(buffer.length, size - position);
      const { bytesRead } = await file.read(buffer, 0, length, position);
      assert.equal(
        bytesRead,
        length,
        "restore must materialize the whole file",
      );
      assert.deepEqual(
        buffer.subarray(0, length),
        expected.subarray(0, length),
      );
      position += bytesRead;
    }
  } finally {
    await file.close();
  }
}

for (const workspace of [
  { name: "2 GiB in four files", files: 4, size: 512 * 1024 * 1024 },
  { name: "20,000 small files", files: 20_000, size: 4096 },
]) {
  test(
    "a real daemon restores " +
      workspace.name +
      " with bounded rereads and flushes",
    { timeout: hangLimitMs * 4 },
    async (t) => {
      const work = await mkdtemp(join(tmpdir(), "computerd-restore-"));
      const root = join(work, "workspace");
      await mkdir(root);
      const storage = new SQLiteTestStorage();
      const db = new Database(storage);
      initializeSchema(db, () => Date.now());
      const fs = new SQLiteWorkspaceProvider(db);
      let child;
      let exited;
      let socket;
      t.after(async () => {
        socket?.terminate();
        if (child) {
          child.kill("SIGTERM");
          await exited;
        }
        storage.close();
        await rm(work, { recursive: true, force: true });
      });
      child = spawn(
        process.execPath,
        [
          "--import",
          fileURLToPath(
            new URL("./restore-work-counts.fixture.mjs", import.meta.url),
          ),
          daemonBundle,
        ],
        {
          env: {
            PATH: process.env.PATH ?? "",
            PORT: "0",
            FUSE_MOUNT: "shim",
            MOUNT_POINT: root,
            TMPDIR: work,
            SHIM_RESTORE_ROOT: root,
          },
          stdio: ["ignore", "pipe", "pipe", "ipc"],
        },
      );
      exited = once(child, "exit");
      let errors = "";
      child.stderr.on("data", (part) => {
        errors += String(part);
      });
      let output = "";
      let port;
      for await (const part of child.stdout.iterator({
        destroyOnReturn: false,
      })) {
        output += String(part);
        const match = / listening on [^:]+:(\d+) .*backend=shim/u.exec(output);
        if (match) {
          port = Number(match[1]);
          break;
        }
      }
      assert.ok(port, errors);
      child.stdout.resume();
      socket = new WebSocket("ws://127.0.0.1:" + port + "/ws");
      await once(socket, "open");
      const sync = newWebSocketRpcSession(socket).sync;
      const before = await counts(child);
      fs.mkdirSync(root, { recursive: true });
      // Four successive snapshots reach the real beforeApply/afterApply join.
      // No post-restore fetch is counted as restore: a save must be allowed to
      // verify uncertain bytes, especially after an external mmap/SQLite write.
      const batches = 4;
      const perBatch = workspace.files / batches;
      const bytes = Buffer.alloc(workspace.size);
      for (let batch = 0; batch < batches; batch++) {
        for (
          let index = batch * perBatch;
          index < (batch + 1) * perBatch;
          index++
        ) {
          bytes.fill(37 + (index % 128));
          fs.writeFileSync(join(root, "file-" + index), bytes);
        }
        assert.ok(
          await pushOnce(db, sync),
          "the real hosted driver must apply the incoming batch",
        );
      }
      const afterRestore = await counts(child);
      const restored = {
        readBytes: afterRestore.readBytes - before.readBytes,
        fences: afterRestore.fences - before.fences,
      };
      const expectedBytes = workspace.files * workspace.size;
      // Repeated nonzero source chunks keep SQLite memory bounded, not disk
      // materialization: independently check every byte of every restored file.
      for (let index = 0; index < workspace.files; index++)
        await verifyFile(
          join(root, "file-" + index),
          workspace.size,
          37 + (index % 128),
        );

      const external = join(root, "outside.txt");
      await writeFile(external, "written after restore");
      await lastSave(sync);
      const checked = await counts(child);
      const entry = await sync.readEntry(external);
      assert.ok(entry);
      assert.equal(entry.kind, "file");
      assert.equal(entry.size, Buffer.byteLength("written after restore"));
      const saved = [];
      for await (const object of await sync.fetchObjects(
        entry.chunks.map((chunk) => chunk.hash),
      ))
        saved.push(Buffer.from(object.bytes));
      assert.equal(Buffer.concat(saved).toString(), "written after restore");
      assert.ok(
        checked.readBytes > afterRestore.readBytes,
        "the counter must observe a real external-file read",
      );
      if (process.platform === "linux") {
        const calibrated = await counts(
          child,
          "restore-work-counts-fence-control",
        );
        assert.ok(
          calibrated.fences > checked.fences,
          "the counter must observe a real syncfs, never a stub",
        );
      }
      t.diagnostic(
        JSON.stringify({
          workspace: workspace.name,
          expectedBytes,
          batches,
          restored,
          lastSave: {
            readBytes: checked.readBytes - afterRestore.readBytes,
            fences: checked.fences - afterRestore.fences,
          },
        }),
      );
      // A deferred safety verification may read each restored byte once, but
      // incoming work must not repeatedly pay for already materialized files.
      assert.ok(
        restored.readBytes <= expectedBytes,
        "restore reread " +
          restored.readBytes +
          " bytes for " +
          expectedBytes +
          " restored bytes",
      );
      // This work budget allows an apply pass and a deferred safety pass per
      // snapshot on the one filesystem; it is not a bound on elapsed time.
      if (process.platform === "linux")
        assert.ok(
          restored.fences <= 2 * batches,
          "apply and deferred verification must not become a flush loop; observed " +
            restored.fences,
        );
      assert.doesNotMatch(
        errors,
        /sync tick failed|failed to write|afterApply hook failed|disk reconcile failed|outgoing verification failed/u,
      );
    },
  );
}
