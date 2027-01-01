// Preloaded in the real daemon. Observe OS I/O without replacing its result,
// delaying a read, disabling a timer or substituting a filesystem fence.
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import files from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import process from "node:process";

const root = process.env.SHIM_RESTORE_ROOT;
assert.ok(root, "the restore fixture must name its private mount");
const counts = { readBytes: 0, fences: 0 };
const open = files.open;
files.open = async function (path, ...args) {
  const file = await open.call(this, path, ...args);
  if (String(path).startsWith(root + "/")) {
    const read = file.read;
    file.read = async function (...input) {
      const result = await read.apply(this, input);
      counts.readBytes += result.bytesRead;
      return result;
    };
  }
  return file;
};
const execFile = childProcess.execFile;
childProcess.execFile = function (command, args, ...rest) {
  if (
    command === "sync" &&
    args[0] === "-f" &&
    (args[2] === root || args[2].startsWith(root + "/"))
  )
    counts.fences++;
  return execFile.call(this, command, args, ...rest);
};
syncBuiltinESMExports();
process.on("message", (message) => {
  if (message === "restore-work-counts") process.send({ ...counts });
  if (message === "restore-work-counts-fence-control")
    childProcess.execFile("sync", ["-f", "--", root], (error) => {
      assert.ifError(error);
      process.send({ ...counts });
    });
});
