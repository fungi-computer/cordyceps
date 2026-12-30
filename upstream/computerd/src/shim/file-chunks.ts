// Files by their chunks (Botanical local change). The shim reads, compares,
// writes and restores a file one chunk at a time, so its memory does not grow
// with the file. Upstream loaded whole files, several copies of one: a
// Computer of 4 GB died while it saved 2 GB.

import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { type FileHandle, open } from "node:fs/promises";
import { CHUNK_SIZE, type SQLiteWorkspaceProvider } from "@cloudflare/dofs";

export const READ_NO_FOLLOW = fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW;

/** The largest file that is saved; upstream's one read of it took no more. */
export const MAX_FILE_BYTES = 2 ** 31 - 1;

export interface Chunk {
  hash: Uint8Array;
  size: number;
}

/** A chunk this read put into the store; no file may have it yet. */
export type StagedChunk = ReturnType<SQLiteWorkspaceProvider["stageChunkSync"]>;

/** One name for a file's content, from its chunks alone. */
export function digestOf(chunks: Chunk[]): string {
  const digest = createHash("sha1");
  for (const { hash } of chunks) digest.update(hash);
  return digest.digest("hex");
}

/** Fill `buffer` from `position`; fewer bytes only when the file ends first. */
export async function readFully(
  file: FileHandle,
  buffer: Uint8Array,
  position: number,
): Promise<number> {
  let done = 0;
  while (done < buffer.byteLength) {
    const { bytesRead } = await file.read(
      buffer,
      done,
      buffer.byteLength - done,
      position + done,
    );
    if (bytesRead === 0) break;
    done += bytesRead;
  }
  return done;
}

const tooLarge = (): Error =>
  Object.assign(new RangeError("The file is too large to save"), {
    code: "ERR_FS_FILE_TOO_LARGE",
  });

/**
 * Put the chunks of a disk file into the store, and nothing into the VFS. Like
 * one read of the whole file, it takes the size the file has when it is opened,
 * and what is there when the file ends before that. A file that has size 0 then
 * is read to its end. The open file is read on also when a program renames or
 * deletes it meanwhile.
 */
export async function stageFile(
  store: SQLiteWorkspaceProvider,
  hostPath: string,
): Promise<StagedChunk[]> {
  const file = await open(hostPath, READ_NO_FOLLOW);
  const chunks: StagedChunk[] = [];
  try {
    const { size } = await file.stat();
    // The opened file: it may have grown since the walk looked.
    if (size > MAX_FILE_BYTES) throw tooLarge();
    const end = size === 0 ? Infinity : size;
    const buffer = Buffer.alloc(Math.min(CHUNK_SIZE, end));
    for (let position = 0; position < end; position += CHUNK_SIZE) {
      const window = buffer.subarray(0, end - position);
      const read = await readFully(file, window, position);
      if (position + read > MAX_FILE_BYTES) throw tooLarge();
      if (read > 0) chunks.push(store.stageChunkSync(window.subarray(0, read)));
      if (read < window.byteLength) break;
    }
    return chunks;
  } catch (error) {
    store.dropChunksSync(chunks);
    throw error;
  } finally {
    await file.close();
  }
}

/** Whether the file at `hostPath` already holds exactly these chunks. */
export async function diskHolds(
  hostPath: string,
  chunks: Chunk[],
): Promise<boolean> {
  try {
    const file = await open(hostPath, READ_NO_FOLLOW);
    try {
      let position = 0;
      const buffer = Buffer.alloc(chunks[0]?.size ?? 0);
      for (const { hash, size } of chunks) {
        const window = buffer.subarray(0, size);
        if ((await readFully(file, window, position)) < size) return false;
        if (!createHash("sha256").update(window).digest().equals(hash))
          return false;
        position += size;
      }
      return (await file.stat()).size === position;
    } finally {
      await file.close();
    }
  } catch {
    // Unreadable is not equal: it is written over.
    return false;
  }
}

/** The stored file's bytes, one chunk after the other. */
export function* contentsOf(
  store: SQLiteWorkspaceProvider,
  chunks: Chunk[],
): Generator<Uint8Array> {
  for (const { hash } of chunks) yield store.chunkSync(hash);
}

/** `size` zero bytes, one chunk after the other. */
export function* zeros(size: number): Generator<Uint8Array> {
  const chunk = Buffer.alloc(Math.min(CHUNK_SIZE, size));
  for (let left = size; left > 0; left -= chunk.byteLength)
    yield chunk.subarray(0, left);
}
