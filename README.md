# Cordyceps (`@fungi.computer/cordyceps`)

Cordyceps ships the background program and the patch tool that a Fungi Computer
uses to keep its files in sync and apply edits.

```mermaid
flowchart LR
  Cordyceps --> Daemon[computerd daemon]
  Cordyceps --> Patch[fungi-apply-patch engine]
  Daemon --> Local[Local, attached folder]
  Daemon --> Container[Computer container]
  Patch --> Tool[apply_patch tool]
```

## Quick start

Build the bundle and run its existing shim-mode proof:

```sh
pnpm --filter @fungi.computer/cordyceps build
pnpm --filter @fungi.computer/cordyceps test
```

The bundle test starts computerd with `PORT=0`, a temporary mount directory, and
`FUSE_MOUNT=shim`, then checks `GET /health`. It stops the child and removes the
fixture directory. See
[`test/computerd-bundle.test.mjs`](test/computerd-bundle.test.mjs).

Resolve the installed executable before starting it with the host configuration:

```ts
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(import.meta.resolve("@fungi.computer/cordyceps/cli"));
console.log(cli);
```

## Common tasks

### Build the bundle and run its proof

The commands are in the Quick start.

### Find the installed daemon

Resolve `@fungi.computer/cordyceps/cli`, also in the Quick start.

### Understand the patch engine

See [Native patch engine](#native-patch-engine).

## Reference

### Overview

`@fungi.computer/cordyceps` bundles Cloudflare's pinned `computerd` daemon with
its vendored DOFS and computer-rpc sources, and ships the source and builder of
the native `fungi-apply-patch` engine behind the `apply_patch` tool. Local runs
the daemon in shim mode for an attached folder and runs its own build of the
engine in its project root; the Computer container copies and starts the same
daemon as its workspace daemon and compiles the engine for its own platform.

## Install or set up

```sh
npm install @fungi.computer/cordyceps
```

Node 22.13 or newer runs the bundled `dist/computerd.cjs`. Spore and the
Computer image already include Cordyceps; install it directly only when you
compose your own Computer host. In the repository, the package build uses
esbuild after `pnpm install --frozen-lockfile`.

## Native patch engine

`fungi-apply-patch` reads one Codex-format patch on stdin and applies it inside
its working directory. It wraps the pinned upstream Codex `codex-apply-patch`
crate ([`native/apply-patch/pin.mjs`](native/apply-patch/pin.mjs)) with Fungi's
rooted, bounded host
([`native/apply-patch/main.rs`](native/apply-patch/main.rs)): paths stay inside
the working directory, input and changes are bounded to 128 KiB, a context
mismatch exits 23 and a malformed patch exits 24.

The package ships the engine's source, never a prebuilt binary, so every
consumer gets an executable for its own platform:

- [`compile.mjs`](native/apply-patch/compile.mjs) compiles one target inside a
  prepared builder (Node, rustup with the pinned Rust toolchain, a C toolchain
  and network access). It verifies the pinned Codex release archive's SHA256,
  builds with the upstream lock unchanged (`--locked`), remaps build paths,
  strips debug information, and writes `fungi-apply-patch` plus `build.json`,
  the license and notice texts of every crate compiled into it.
- `fungi-apply-patch-build --out <dir> [--target <platform>]`
  ([`build.mjs`](native/apply-patch/build.mjs)) builds for a host. Linux targets
  build in a digest-pinned Ubuntu 22.04 container (glibc 2.35 floor), and macOS
  targets cross-build from Linux in a pinned cargo-zigbuild container, each as
  an ordinary `docker build --output` ([`docker/`](native/apply-patch/docker)).
  A macOS host builds its own target natively through rustup. One immutable
  artifact per pin, wrapper and target is shared under
  `${XDG_CACHE_HOME:-~/.cache}/fungi/native-patch/`; concurrent misses serialize
  on `proper-lockfile`, publication is atomic, and a cache hit verifies its
  checksums before restoring the executable and notices. A mismatch is refused
  rather than silently reused or rebuilt under the same pin.
- The Computer image's Dockerfile copies this directory and runs `compile.mjs`
  in a builder stage, so the image's engine always matches the image's platform.

```sh
pnpm --filter @fungi.computer/cordyceps build:native
```

## Core concepts

- **The package composes vendored sources.**
  [`scripts/build.mjs`](scripts/build.mjs) bundles the pinned
  `upstream/computerd`, `upstream/dofs`, and `upstream/rpc` trees.
  `upstream/PROVENANCE.md` records the source revision and Botanical changes.
- **Local uses the shim.** Local selects `FUSE_MOUNT=shim`, binds the daemon to
  an available port, and connects through loopback. Its host-side folder is
  synchronized with the in-memory virtual filesystem when a peer pushes or
  fetches. An idle folder is not read again while the operating system reports
  no change in it.
- **The Computer container owns runtime startup.** Its image copies the bundle
  to `/opt/fungi/computerd.cjs`; the container init process starts it alongside
  the terminal service. The configured FUSE backend and container privileges
  determine whether the mount succeeds.

## API reference

The package exports `./cli`, which resolves to the built CommonJS daemon, and
`./native/apply-patch/*`, the engine's source and builder, with the
`fungi-apply-patch-build` bin. It also exports `./native/bwrap/*` with the
`fungi-bwrap-build` bin. The daemon's runtime configuration is read from
environment variables such as `PORT`, `MOUNT_POINT`, `FUSE_MOUNT`, and optional
`UPSTREAM_URL`. The
[`upstream/computerd/README.md`](upstream/computerd/README.md),
[`upstream/dofs/README.md`](upstream/dofs/README.md), and
[`upstream/rpc/README.md`](upstream/rpc/README.md) describe the vendored layers;
the build script and [`upstream/PROVENANCE.md`](upstream/PROVENANCE.md) describe
this package's composition and local changes.

## Examples

The bundle test is the runnable example: it launches the built daemon with the
userspace shim, requests its health endpoint, and shuts it down. Local's caller
selects the same shim explicitly. The shim supports an attached local folder
when FUSE is unavailable; it is not a production-grade replacement for a real
mount.

## Limits and errors

Computerd requires Node 22.13 or newer. A FUSE mount needs the matching host or
container support; the daemon's automatic backend selection can choose the shim
when a FUSE device is unavailable. The shim reconciles writes across the
host-folder boundary and can have races between writers. The daemon's virtual
filesystem is not itself durable on disk. When `UPSTREAM_URL` is configured, the
vendored sync client connects the virtual filesystem to that upstream;
persistence and recovery depend on that owner.

Sync snapshots commit dirty open-file buffers before capturing their cursor,
without closing the file handles. A failed commit or shim reconciliation refuses
the snapshot and preserves the dirty bytes for another save. A requested
teardown checkpoint requires the snapshot's flush confirmation. Ordinary
synchronization does not require that proof; an older peer remains usable for
ordinary work but cannot qualify a teardown save.

The disk shim compares size, device, inode, modification time and change time
without rounding nanoseconds. A reusable stamp must be older than **2 seconds
plus size / (50 MiB/s)**, aging from kernel change time. Only while ctime is
ahead of the current pre-writeback fence does age use the earlier of ctime and
the fence at which that exact stamp was first seen. This settles an unchanged
file whose ctime is ahead of the clock after a clock rollback or on a faster
machine. A changed stamp starts its own observation window. The comparison uses
the start of the writeback fence, before the file is read: a long walk or a wait
after a read cannot make its earlier stamp trustworthy. An unsettled file is
read again in the next pass. Last saves always walk, including unsettled files;
settled, matching files need metadata rather than another content read.

A `chmod`/`chown` sweep changes ctime even when content is unchanged: the first
pass content-reads the affected tree, and further passes can reread it until the
new stamps settle. The size-scaled window also has a repeated-read cost: for a
fresh 10 GiB stamp it is **206.8 seconds**, and each pass in that window would
require another full content read, not just a metadata walk. That is the rule's
cost, not a claim that the shim supports a 10 GiB file: its existing per-file
limit remains just under 2 GiB. The manual 10 GiB benchmark below measures
physical writeback/read cost separately from shim ingestion.

On Linux, coreutils `sync` must be in `PATH`. Each walk uses `sync -f` once per
filesystem, including submounts, before sampling reusable stamps; a failed fence
refuses the save. On the pinned Linux 6.1.141/ext4 guest, writeback re-protects
dirty mapped pages so later mapped writes update their times. Other platforms
keep the metadata walk without any added fsync. macOS mmap behavior and cost are
**not qualified** here.

The settling interval is a heuristic, not proof that a write syscall has ended.
A sufficiently slow in-flight write can outlast it and later change bytes
without another stamp change, even after `syncfs` or `fdatasync`. The separate
#3889 writer pause is intended to close the live-writer gap during the final
copy; it is not built here and is not a reason to call this copy atomic today.
It also cannot retroactively repair a stamp already accepted during an
over-budget write. There is no open-file inventory or content fallback.

Saved folders are **not restricted to ext4**: an attached folder or a submount
can be tmpfs. The guest room's private tmpfs namespace does not exclude those
cases. tmpfs does not get the ext4 mapped-write timestamp guarantee; its
writable-mmap case remains a known limit, retained as a test of that limit.

The regression can be stressed without sleeps or retries of individual saves:

```sh
pnpm --filter @fungi.computer/cordyceps build
SHIM_SQLITE_REPETITIONS=1000 node --import tsx --test \
  --test-name-pattern='a program that has the file open|a real daemon saves same-tick|last save keeps SQLite' \
  packages/cordyceps/test/computerd-shim.test.mjs
```

For the kernel rule and its cost on ext4, the explicit local qualification uses
the pinned Docker guest kernel, KVM, Firecracker, a static `/usr/bin/busybox`,
`cc` and `mkfs.ext4`. It fetches nothing, needs no host root, and creates only
its own disposable disk under `.botanical/`. `--benchmark` writes **10 GiB** of
real file data plus 100,000 small files on a 12 GiB guest disk; it is not a
sparse-file timing. The console records dirty bytes and clean/dirty writeback
separately. It deletes its own disk/tree and retains the console and config.

```sh
pnpm --filter @fungi.computer/cordyceps run prove:shim-writeback \
  --kernel /path/to/pinned/vmlinux --benchmark
```

The long-write falsification is separate from the cost benchmark. It limits a
writer inside the disposable guest's own cgroup, not the host. On the pinned
kernel these commands demonstrate the known limit and exit nonzero: a complete
file inspection can finish before the write, whose eventual completion leaves
the same stamp. `--file-sync` selects `fdatasync` instead of `syncfs`. This
failure is not reported as a passing repaired case.

```sh
pnpm --filter @fungi.computer/cordyceps run prove:shim-writeback \
  --kernel /path/to/pinned/vmlinux --long-write
pnpm --filter @fungi.computer/cordyceps run prove:shim-writeback \
  --kernel /path/to/pinned/vmlinux --long-write --file-sync
```

## Contribute and license

Run `pnpm --filter @fungi.computer/cordyceps build` and
`pnpm --filter @fungi.computer/cordyceps test` after changing the bundle
composition. Review [`upstream/PROVENANCE.md`](upstream/PROVENANCE.md) for
attribution and local patches; [`upstream/LICENSE`](upstream/LICENSE) contains
the vendored MIT license. The patch engine is derived from OpenAI Codex under
the [Apache-2.0 license](native/apply-patch/LICENSE.codex), which ships in the
package tarball; each build's `build.json` carries the license and notice texts
of every crate compiled into it.

## Packed consumer readiness

Run `pnpm run build`, `pnpm run pack` and `pnpm run stranger` in this package.
The maintained stranger proof installs only package tarballs into a fresh npm
consumer, checks the exact shipped files, runs the public runtime fixture and
compiles every JavaScript entrypoint with strict NodeNext and no library-check
skip.

A Restart checkpoint can request a held write barrier. The real FUSE data layer
rejects new mutations, including writes through open handles, until its RPC
capability is released. The barrier is shared across RPC sessions and checks
peer pushes again after their streams drain. A disk shim or disabled mount
refuses the barrier because writes outside the VFS cannot be paused safely.
