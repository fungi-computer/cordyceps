# @fungi.computer/cordyceps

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
