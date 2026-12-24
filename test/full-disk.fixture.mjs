/* global console, process */
// Runs on a small disk of its own, which it really fills. Arguments: the bundle
// of the daemon, the bundle of the Hub's side, and that disk's folder.
import { Buffer } from "node:buffer";
import { rmSync, statfsSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

const [, , computerBundle, hostBundle, disk] = process.argv;
const require = createRequire(import.meta.url);
const computer = require(computerBundle);
const host = require(hostBundle);
const filler = join(disk, "filler");
const files = 400;

function fill(freePages) {
  const { bavail, bsize } = statfsSync(disk);
  writeFileSync(filler, Buffer.alloc(Math.max(0, bavail - freePages) * bsize));
}

function contents(fs) {
  return fs
    .readdirSync("/project")
    .sort()
    .map((name) => [name, fs.readFileSync(`/project/${name}`, "utf8")]);
}

const results = [];
for (let freePages = 0; freePages < 8; freePages++) {
  const db = computer.openStore([disk]);
  // With the usual cache, only thousands of deletes reach the disk before the end.
  db.run("PRAGMA cache_size = 1");
  const fs = new computer.SQLiteWorkspaceProvider(db);
  fs.mkdirSync("/project");
  for (let i = 0; i < files; i++)
    fs.writeFileSync(`/project/${"old".repeat(20)}${i}`, `old ${i}`);

  const hub = new host.Database(new host.SQLiteTestStorage());
  host.initializeSchema(hub, () => Date.now());
  const hubFs = new host.SQLiteWorkspaceProvider(hub);
  const rpc = computer.createSyncServer(db);
  await host.pullOnce(hub, rpc);
  for (const [name] of contents(hubFs)) hubFs.unlinkSync(`/project/${name}`);
  for (let i = 0; i < 5; i++)
    hubFs.writeFileSync(`/project/new${i}`, `new ${i}`);

  const before = JSON.stringify(contents(fs));
  const wanted = JSON.stringify(contents(hubFs));
  fill(freePages);
  const result = { freePages };
  const refused = await host.pushOnce(hub, rpc).then(
    () => undefined,
    (error) => error.message,
  );
  if (refused !== undefined) {
    result.refused = refused;
    result.untouched = JSON.stringify(contents(fs)) === before;
    rmSync(filler);
    await host.pushOnce(hub, rpc);
  }
  result.arrived = JSON.stringify(contents(fs)) === wanted;
  result.integrity = db.scalar("PRAGMA integrity_check");
  results.push(result);
  rmSync(filler, { force: true });
}
console.log(JSON.stringify(results));
process.exit();
