// Disk identity after writeback. Without the fence, mmap can change an
// already-dirty page without changing either timestamp.
import type { BigIntStats } from "node:fs";

export type FileStamp = Pick<
  BigIntStats,
  "dev" | "ino" | "size" | "mtimeNs" | "ctimeNs"
>;

/** Retain only the five fields, not every stat field and its Date objects. */
export function fileStamp({ dev, ino, size, mtimeNs, ctimeNs }: FileStamp): FileStamp {
  return { dev, ino, size, mtimeNs, ctimeNs };
}

/** Match the filesystem's precision, without rounding epoch nanoseconds. */
export function sameStamp(a: FileStamp, b: FileStamp): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs
  );
}

/**
 * User-selected settling heuristic: more than 2s + size/(50MiB/s). It is not
 * proof that a write() has finished; slower writes remain a documented limit.
 * Measure age BEFORE the writeback fence. Never let a fresh stamp become
 * trustworthy merely by waiting during/after reading:
 * another same-tick write may already have followed it, or a mapped page may
 * have been dirtied again while a long walk was reaching it.
 * Use the earlier fence boundary, not the end of a long walk or content read.
 * ctime owns age, including for writes first seen during a long walk, and
 * covers programs that restore mtime. Only while ctime is ahead of the current
 * fence may the earlier first-seen fence supply age for clock rollback/skew.
 * Once the current fence reaches ctime, use ctime alone, not the walk's start.
 */
export function settledStamp(
  stamp: FileStamp,
  beforeFenceMs: number,
  firstSeenFenceMs = beforeFenceMs,
): FileStamp | undefined {
  const firstSeenNs = BigInt(firstSeenFenceMs) * 1_000_000n;
  const since = stamp.ctimeNs > BigInt(beforeFenceMs) * 1_000_000n
    ? (stamp.ctimeNs < firstSeenNs ? stamp.ctimeNs : firstSeenNs)
    : stamp.ctimeNs;
  const beyondFloor = BigInt(beforeFenceMs) * 1_000_000n -
    since - 2_000_000_000n;
  // ctime is the kernel's change time. A deliberately future mtime must not
  // keep an otherwise old, unchanged archive tree permanently racy.
  // Cross multiplication preserves the strict boundary without rounding a
  // fractional nanosecond or converting a large file size to Number.
  return beyondFloor * (50n * 1024n * 1024n) > stamp.size * 1_000_000_000n
    ? stamp
    : undefined;
}
