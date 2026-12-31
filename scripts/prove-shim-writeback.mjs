// Explicit local qualification, not an ordinary package test. Requires KVM,
// Firecracker, a static busybox, cc and mkfs.ext4. Never fetches a kernel.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { resolve, join } from "node:path";
import process from "node:process";
import { text } from "node:stream/consumers";
import { fileURLToPath, URL } from "node:url";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    kernel: { type: "string" },
    benchmark: { type: "boolean", default: false },
    "long-write": { type: "boolean", default: false },
    "file-sync": { type: "boolean", default: false },
  },
});
assert.ok(
  values.kernel,
  "--kernel must name the locally available pinned kernel",
);
assert.ok(
  !values["file-sync"] || values["long-write"],
  "--file-sync selects a fence only in the --long-write probe",
);
const kernel = resolve(values.kernel);
const digest = createHash("sha256")
  .update(await readFile(kernel))
  .digest("hex");
assert.equal(
  digest,
  "86e9816b6d71682df5a5835451344b262e8a2d88a4f1d2042caedecff573315d",
  "use the Docker guest kernel pinned by tooling/celld-platform/computer-vm/kernel/README.md",
);
const packageRoot = fileURLToPath(new URL("..", import.meta.url));
const output = join(packageRoot, ".botanical");
await mkdir(output, { recursive: true });
const directory = await mkdtemp(join(output, "writeback-proof-"));
const tree = join(directory, "tree");
for (const name of ["bin", "proc", "dev", "sys"])
  await mkdir(join(tree, name), { recursive: true });

const options = { stdio: ["ignore", "pipe", "pipe"] };

async function run(child) {
  const [[code, signal], stdout, stderr] = await Promise.all([
    once(child, "close"),
    text(child.stdout),
    text(child.stderr),
  ]);
  if (code !== 0)
    throw new Error(
      `${child.spawnfile} exited ${String(code)} (${String(signal)}): ${stderr}`,
    );
  if (stderr) process.stderr.write(stderr);
  return stdout;
}

try {
  await copyFile("/usr/bin/busybox", join(tree, "bin/busybox"));
  await run(
    spawn(
      "cc",
      [
        "-O2",
        "-Wall",
        "-Wextra",
        "-static",
        join(packageRoot, "test/mmap-writeback.fixture.c"),
        "-o",
        join(tree, "probe"),
      ],
      options,
    ),
  );
  if (values.benchmark)
    await run(
      spawn(
        "cc",
        [
          "-O2",
          "-Wall",
          "-Wextra",
          "-static",
          join(packageRoot, "test/shim-save-benchmark.fixture.c"),
          "-o",
          join(tree, "benchmark"),
        ],
        options,
      ),
    );
  await writeFile(
    join(tree, "init"),
    `#!/bin/busybox sh
/bin/busybox mount -t proc proc /proc
/bin/busybox mount -t sysfs sysfs /sys
/probe${values["long-write"] ? " --long-write" : ""}${values["file-sync"] ? " fdatasync" : ""}
code=$?
if test -x /benchmark; then
  /benchmark
  other=$?
  test "$other" = 0 || code=$other
fi
echo "PROBE_EXIT=$code"
/bin/busybox reboot -f
`,
  );
  await chmod(join(tree, "init"), 0o755);
  const disk = join(directory, "root.ext4");
  await run(
    spawn(
      "truncate",
      ["-s", values.benchmark || values["long-write"] ? "12G" : "128M", disk],
      options,
    ),
  );
  await run(spawn("mkfs.ext4", ["-q", "-F", "-d", tree, disk], options));
  const config = join(directory, "config.json");
  await writeFile(
    config,
    JSON.stringify({
      "boot-source": {
        kernel_image_path: kernel,
        boot_args:
          "console=ttyS0 reboot=k panic=1 pci=off root=/dev/vda rw rootfstype=ext4 init=/init",
      },
      drives: [
        {
          drive_id: "root",
          path_on_host: disk,
          is_root_device: true,
          is_read_only: false,
          cache_type: "Writeback",
        },
      ],
      "machine-config": { vcpu_count: 2, mem_size_mib: 512 },
    }),
  );
  const transcript = await run(
    spawn("firecracker", ["--no-api", "--config-file", config], options),
  );
  await writeFile(join(directory, "console.log"), transcript);
  process.stdout.write(
    transcript
      .split("\n")
      .filter((line) =>
        /^(KERNEL |PROBE |TICK |LONG_WRITE |MEASURE |KERNEL_RULE_PASS|BENCHMARK_PASS|PROBE_EXIT)/u.test(
          line,
        ),
      )
      .join("\n") + "\n",
  );
  process.stdout.write(
    `kernel sha256=${digest}; console=${join(directory, "console.log")}\n`,
  );
  assert.ok(transcript.includes("KERNEL_RULE_PASS"));
  assert.ok(transcript.includes("PROBE_EXIT=0"));
  if (values.benchmark) assert.ok(transcript.includes("BENCHMARK_PASS"));
} finally {
  // Only this invocation's private disk/tree; retain console and config.
  await rm(join(directory, "root.ext4"), { force: true });
  await rm(tree, { recursive: true, force: true });
}
