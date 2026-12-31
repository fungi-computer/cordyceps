import { execFile } from "node:child_process";

/**
 * Linux sync(1)'s -f is syncfs(2), not a whole-machine sync. Wait for writeback
 * on this filesystem BEFORE sampling stamps: ext4 write-protects written-back
 * mapped pages, so their next write must update the inode's times again.
 * The fresh-stamp rule still covers a second write within that same tick.
 *
 * Other platforms retain the metadata walk without fsync; their mmap behavior
 * is not qualified here. A failed Linux fence fails the save.
 */
async function writeBackFilesystem(path: string): Promise<void> {
  if (process.platform !== "linux") return;
  await new Promise<void>((resolve, reject) => {
    execFile("sync", ["-f", "--", path], {
      env: { PATH: process.env.PATH ?? "", LC_ALL: "C" },
      maxBuffer: 4096,
    }, (error) => {
      if (error === null) resolve();
      else reject(error);
    });
  });
}

/** One fence per device in a walk, including mounted filesystems below root. */
export class WritebackPass {
  readonly #at = new Map<bigint, number>();
  #failure: unknown;
  constructor(
    private readonly beforeWalkMs?: number,
    private readonly root?: { path: string; device: bigint },
  ) {}

  assertSucceeded(): void {
    if (this.#failure !== undefined) throw this.#failure;
  }

  at(device: bigint): number | undefined {
    return this.#at.get(device);
  }

  async fence(path: string, device: bigint): Promise<void> {
    if (this.#at.has(device)) return;
    const at = this.beforeWalkMs ?? Date.now();
    try {
      await writeBackFilesystem(this.root?.device === device ? this.root.path : path);
    } catch (error) {
      this.#failure = error;
      throw error;
    }
    this.#at.set(device, at);
  }
}
