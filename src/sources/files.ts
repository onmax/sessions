import type { Dirent } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import type { SourceFile } from "../core/types.ts";

/** File system calls waiting at once, so a large store never queues them all. */
const IN_FLIGHT = 64;

/**
 * The last path segment, cut at `/` or a backslash, since no harness puts either in a file name.
 * @param path - A session file path or bare file name.
 * @returns {string} The file name with its extension.
 */
export function fileName(path: string): string {
  return path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1);
}

function errorCode(error: unknown): unknown {
  return error instanceof Error && "code" in error ? error.code : undefined;
}

/**
 * Runs a file system call per item, a batch at a time, so timers and I/O run in between.
 * @param items - What to ask about.
 * @param task - The call for one item.
 * @returns {Promise<Result[]>} The answers, in the order of `items`.
 */
async function batched<Item, Result>(
  items: readonly Item[],
  task: (item: Item) => Promise<Result>,
): Promise<Result[]> {
  const results: Result[] = [];
  for (let start = 0; start < items.length; start += IN_FLIGHT) {
    const batch = items.slice(start, start + IN_FLIGHT);
    results.push(...(await Promise.all(batch.map((item) => task(item)))));
  }
  return results;
}

async function directoryEntries(dir: string): Promise<Dirent[]> {
  try {
    return await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (errorCode(error) === "ENOENT") return [];
    throw error;
  }
}

/**
 * Walks a directory tree without holding the event loop, one level of folders after another.
 * @param root - Directory to walk; a missing one holds nothing.
 * @returns {Promise<string[]>} Every path that isn't a folder, depth first in directory order.
 */
export async function walkedFiles(root: string): Promise<string[]> {
  const listings = new Map<string, readonly { path: string; folder: boolean }[]>();
  for (let level = [root]; level.length > 0;) {
    const nested = await batched(level, async (folder) => {
      const entries = (await directoryEntries(folder)).map((entry) => ({
        path: join(folder, entry.name),
        folder: entry.isDirectory(),
      }));
      listings.set(folder, entries);
      return entries.filter((entry) => entry.folder).map((entry) => entry.path);
    });
    level = nested.flat();
  }
  const files: string[] = [];
  const collect = (folder: string): void => {
    for (const entry of listings.get(folder) ?? []) {
      if (entry.folder) collect(entry.path);
      else files.push(entry.path);
    }
  };
  collect(root);
  return files;
}

/**
 * Stats session files without opening them or holding the event loop; a file gone since the
 * walk drops out.
 * @param paths - Session files from a directory walk.
 * @param sessionOf - The session a file holds, as `read()` names it.
 * @returns {Promise<SourceFile[]>} The files, oldest write first.
 */
export async function listedFiles(
  paths: readonly string[],
  sessionOf: (path: string) => string,
): Promise<SourceFile[]> {
  const files = await batched(paths, async (path): Promise<SourceFile[]> => {
    try {
      const stats = await stat(path);
      if (!stats.isFile()) return [];
      return [{ path, sessionId: sessionOf(path), size: stats.size, mtime: stats.mtimeMs }];
    } catch (error) {
      if (errorCode(error) === "ENOENT" || errorCode(error) === "ENOTDIR") return [];
      throw error;
    }
  });
  return files.flat().toSorted((left, right) => left.mtime - right.mtime);
}
