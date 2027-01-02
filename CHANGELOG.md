# @fungi.computer/cordyceps

## 0.6.14

### Patch Changes

- Updated dependencies
  - @fungi.computer/cairn@0.1.4
  - @fungi.computer/computer-contract@0.9.5

## 0.6.13

### Patch Changes

- @fungi.computer/computer-contract@0.9.4

## 0.6.12

### Patch Changes

- @fungi.computer/computer-contract@0.9.3

## 0.6.11

### Patch Changes

- @fungi.computer/computer-contract@0.9.2

## 0.6.10

### Patch Changes

- @fungi.computer/computer-contract@0.9.1

## 0.6.9

### Patch Changes

- Updated dependencies
  - @fungi.computer/computer-contract@0.9.0

## 0.6.8

### Patch Changes

- @fungi.computer/computer-contract@0.8.8

## 0.6.7

### Patch Changes

- @fungi.computer/computer-contract@0.8.7

## 0.6.6

### Patch Changes

- @fungi.computer/computer-contract@0.8.6

## 0.6.5

### Patch Changes

- @fungi.computer/computer-contract@0.8.5

## 0.6.4

### Patch Changes

- Updated dependencies
  - @fungi.computer/computer-contract@0.8.4

## 0.6.3

### Patch Changes

- @fungi.computer/computer-contract@0.8.3

## 0.6.2

### Patch Changes

- Changes since 0.6.1:

  - fix(computer): finish empty restore inside the daemon
  - fix(computer): keep restore verification off the incoming queue

- @fungi.computer/computer-contract@0.8.2

## 0.6.1

### Patch Changes

- Changes since 0.6.0:

  - fix(computer): age mid-walk writes from their own ctime
  - fix(computer): settle unchanged disk stamps after clock rollback
  - fix(computer): notice rapid same-size disk edits during saves

- @fungi.computer/computer-contract@0.8.1

## 0.6.0

### Minor Changes

- Changes since 0.5.8:

  - fix(cordyceps): cross-generate ARM namespace filter with pinned libseccomp
  - fix(repository): align guest-room gate declarations and fixtures
  - fix(computer): report guest failures through typed outcomes
  - feat(computer): start the guest supervisor through real init
  - fix(computer): withdraw the door when its supervisor ends
  - fix(computer): stack namespace walls and deny shared keys
  - feat(computer): checkpoint the red root supervisor

### Patch Changes

- Updated dependencies
  - @fungi.computer/computer-contract@0.8.0

## 0.5.8

### Patch Changes

- Changes since 0.5.7:

  - fix(computer): leave no unused chunks of a failed file in the guest store
  - fix(computer): read and restore files in pieces, not whole

## 0.5.7

### Patch Changes

- Changes since 0.5.6:

  - fix(cordyceps): drop a release process note from the README

## 0.5.6

### Patch Changes

- Changes since 0.5.5:

  - fix(computer): keep a person's file name out of the daemon's log
  - fix(computer): log a deleted path that has to stay
  - fix(computer): refuse a push whole when the disk fills up in the middle
  - fix(computer): run commands in the project's folders, and read on a full
    disk
  - fix(computer): keep the daemon's copy of a project out of memory
  - fix(computer): take in the folder before applying what the Computer pushes
  - fix(computer): never let a save wait behind queued folder walks
  - fix(computer): type the opened file of an overwrite
  - fix(computer): keep a program's file when closing the old one fails
  - perf(computer): look at the files of an own disk without the thread pool
  - perf(computer): stop reading an idle attached folder all the time
  - perf(computer): look up one name without reading its whole folder
  - fix(computer): remove only the daemon's own failed file
  - perf(computer): write a new file straight to its place
  - fix(computer): keep a file that is made again right after its deletion
  - fix(computer): never save a file whose writer died half way
  - fix(computer): keep open files and list what only the disk misses
  - fix(computer): never save a file that a full disk cut off
  - fix(cordyceps): count the files a guest itself failed to store
  - fix(cordyceps): report the files a guest sync could not save
  - fix(computer): isolate timed-out saves from shared sync
  - fix(computer): cancel timed-out workspace synchronization

## 0.5.5

### Patch Changes

- Changes since 0.5.4:

  - fix(cordyceps): build the arm64 sandbox without arm64 libc packages

## 0.5.4

### Patch Changes

- Changes since 0.5.3:

  - fix(computer): preserve the checkpoint capability type
  - fix(computer): bound restart saves and hold guest writes
  - fix(computer): require flush proof only for teardown saves
  - fix(computer): clear buffers after saving closed files
  - fix(computer): save workspace before owner restart

## 0.5.3

### Patch Changes

- Changes since 0.5.2:

  - fix(tooling): pack each package once for every stranger proof

## 0.5.2

### Patch Changes

- Changes since 0.5.1:

  - fix(repository): route process signals through validated owners

## 0.5.1

### Patch Changes

- Changes since 0.5.0:

  - fix(computer): delete, sync and save without losing linked or newer files
  - fix(oyster): share package staging and preserve setup failures

## 0.5.0

### Minor Changes

- Changes since 0.4.3:

  - feat(repository): count errors rebuilt without their cause

## 0.4.3

### Patch Changes

- Changes since 0.4.2:

  - fix(cordyceps): finish a command on its pipes closing, not on shell exit
  - fix(cordyceps): drop output written after a command's record closed
  - fix(cordyceps): end a stopped command's whole session, then kill what
    ignored it

## 0.4.2

### Patch Changes

- Changes since 0.4.1:

  - fix(cordyceps): use globalThis.fetch in the bwrap source build
  - fix(cordyceps): build bubblewrap from a host-cached pinned tarball
  - fix(cordyceps): retry the pinned bubblewrap source download

## 0.4.1

### Patch Changes

- Changes since 0.4.0:

  - fix(cordyceps): wait for the native-patch cache lock while its holder lives
  - fix(docs): build each package before its own docs check

## 0.4.0

### Minor Changes

- Changes since 0.3.1:

  - feat(local): enforce Linux permission sandbox profiles
  - fix(repo): keep native builds on lent tool homes only
  - fix(cordyceps): build native patch with the pinned rustc and cache home
  - fix(local): key native patch cache by wrapper digest
  - fix(truffle): check protected Files targets before and after approval
  - fix(local): align Codex-style Git gates and docs

## 0.3.1

### Patch Changes

- Changes since 0.3.0:

  - fix(release): build Spore's Linux arm64 bubblewrap helper

## 0.3.0

### Minor Changes

- Changes since 0.2.2:

  - feat(stranger): typecheck each public entry in its own environment
  - fix(stranger): align the Oyster closure inventories and local dependencies

## 0.2.2

### Patch Changes

- Initial public release of @fungi.computer/cordyceps.
