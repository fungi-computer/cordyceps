// Build-time regression proof of the emitted bytes, using libseccomp's own
// syscall resolver, BPF decoder and simulator. No target syscall is executed.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import console from "node:console";

const [target, output] = process.argv.slice(2);
const arch = { "linux-x64": "x86_64", "linux-arm64": "aarch64" }[target];
assert.ok(arch && output, "Expected target and filter directory");
const options = { encoding: "utf8" };
const checkedOutput = (result) => {
  if (result.error) throw result.error;
  assert.equal(result.status, 0, `libseccomp tool: ${result.stderr}`);
  return result.stdout.trim();
};
const nr = (name) => {
  const value = Number(
    checkedOutput(
      spawnSync("/filter-tools/scmp_sys_resolver", ["-a", arch, name], options),
    ),
  );
  assert.ok(
    Number.isInteger(value) && value >= 0,
    `Unknown ${arch} syscall: ${name}`,
  );
  return value;
};
const check = (filter, name, argument, expected) => {
  const number = nr(name);
  const actual = checkedOutput(
    spawnSync(
      "/filter-tools/scmp_bpf_sim",
      [
        "-f",
        join(output, filter),
        "-a",
        arch,
        "-s",
        String(number),
        "-0",
        String(argument),
      ],
      options,
    ),
  );
  assert.equal(actual, expected, `${arch} ${filter} ${name}(${argument})`);
  return { name, number, argument, actual };
};
const namespaceFilter = "fungi-seccomp-namespaces.bpf";
const checks = [];
for (const name of [
  "clone3",
  "setns",
  "mount",
  "umount2",
  "pivot_root",
  "open_tree",
  "move_mount",
  "fsopen",
  "fsconfig",
  "fsmount",
  "fspick",
  "mount_setattr",
  "open_tree_attr",
]) {
  checks.push(
    check(
      namespaceFilter,
      name,
      0,
      name === "clone3" ? "ERRNO(38)" : "ERRNO(1)",
    ),
  );
}
assert.equal(nr("open_tree_attr"), 467);
assert.equal(nr("mount_setattr"), 442);
for (const name of ["clone", "unshare"]) {
  for (const flag of [
    0x10000000,
    0x00020000,
    ...(name === "unshare" ? [0x00100000] : []),
  ]) {
    checks.push(check(namespaceFilter, name, flag, "ERRNO(1)"));
    checks.push(check(namespaceFilter, name, flag | 0x100, "ERRNO(1)"));
  }
  checks.push(check(namespaceFilter, name, 0, "ALLOW"));
}
// CLONE_PARENT_SETTID is the unshare-only new empty-mount bit; threads keep it.
checks.push(check(namespaceFilter, "clone", 0x00100000, "ALLOW"));
checks.push(check(namespaceFilter, "getpid", 0, "ALLOW"));
for (const filter of ["fungi-seccomp.bpf", "fungi-seccomp-workspace.bpf"]) {
  for (const name of ["io_uring_setup", "io_uring_enter", "io_uring_register"])
    checks.push(check(filter, name, 0, "ERRNO(1)"));
  checks.push(check(filter, "socket", 40, "ERRNO(1)"));
  checks.push(check(filter, "socket", 0x100000028, "ERRNO(1)"));
  checks.push(
    check(
      filter,
      "socket",
      1,
      filter === "fungi-seccomp.bpf" ? "ERRNO(1)" : "ALLOW",
    ),
  );
  checks.push(check(filter, "socket", 2, "ALLOW"));
}
console.log(
  checkedOutput(
    spawnSync("/filter-tools/scmp_bpf_disasm", ["-a", arch], {
      ...options,
      input: readFileSync(join(output, namespaceFilter)),
    }),
  ),
);
console.log(JSON.stringify({ proof: "emitted-seccomp-filters", arch, checks }));
