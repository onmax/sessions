import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix, sep, win32 } from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import type { Source } from "../../src/core/types.ts";
import { ClaudeSource } from "../../src/sources/claude.ts";
import { CodexSource } from "../../src/sources/codex.ts";
import { fileName, listedFiles } from "../../src/sources/files.ts";
import { GeminiSource } from "../../src/sources/gemini.ts";
import { OpenClawSource } from "../../src/sources/openclaw.ts";
import { PiSource } from "../../src/sources/pi.ts";

let directory: string | undefined;
afterEach(() => {
  if (directory) rmSync(directory, { recursive: true, force: true });
  directory = undefined;
});

describe("fileName", () => {
  it("names the file in a Windows path, wherever the reader runs", () => {
    const path = win32.join("C:\\Users\\me\\.claude\\projects", "proj", "abc.jsonl");
    expect(fileName(path)).toBe("abc.jsonl");
  });

  it("names the file in a POSIX path", () => {
    expect(fileName(posix.join("/home/me/.claude/projects", "proj", "abc.jsonl"))).toBe(
      "abc.jsonl",
    );
  });

  it("takes the last separator when a path mixes both", () => {
    expect(fileName("C:/Users/me\\.codex/sessions\\rollout.jsonl")).toBe("rollout.jsonl");
  });

  it("keeps a bare file name whole", () => {
    expect(fileName("abc.jsonl")).toBe("abc.jsonl");
  });
});

/**
 * Counts event loop turns while a call is pending. A call that blocks the loop gets none.
 * @param run - The call to wait for.
 * @returns {Promise<number>} Turns the loop took before the call settled.
 */
async function turnsDuring(run: () => Promise<unknown>): Promise<number> {
  let turns = 0;
  let pending = true;
  const turn = (): void => {
    turns += 1;
    if (pending) setImmediate(turn);
  };
  setImmediate(turn);
  await run();
  pending = false;
  return turns;
}

/** More files than one batch of stats holds. */
const MANY = 200;

describe("listedFiles", () => {
  it("lists files oldest write first and drops what is missing or not a file", async () => {
    directory = mkdtempSync(join(tmpdir(), "sessions-files-"));
    mkdirSync(join(directory, "folder.jsonl"));
    const written = Array.from({ length: MANY }, (_, index) => {
      const path = join(directory ?? "", `${index}.jsonl`);
      const seconds = 1_700_000_000 + ((index * 7) % 50);
      writeFileSync(path, "x".repeat(index));
      utimesSync(path, seconds, seconds);
      return { path, sessionId: `session-${index}.jsonl`, size: index, mtime: seconds * 1000 };
    });
    const paths = [
      join(directory, "gone.jsonl"),
      join(directory, "folder.jsonl"),
      ...written.map((file) => file.path),
      join(directory, "0.jsonl", "under-a-file.jsonl"),
    ];

    const files = await listedFiles(paths, (path) => `session-${fileName(path)}`);

    expect(files).toEqual([...written].sort((left, right) => left.mtime - right.mtime));
  });

  it("lets the event loop turn between batches of stats", async () => {
    directory = mkdtempSync(join(tmpdir(), "sessions-files-"));
    const paths = Array.from({ length: MANY }, (_, index) => join(directory ?? "", `${index}`));
    for (const path of paths) writeFileSync(path, "");
    let files: unknown[] = [];

    const turns = await turnsDuring(async () => {
      files = await listedFiles(paths, fileName);
    });

    expect(files).toHaveLength(MANY);
    expect(turns).toBeGreaterThan(1);
  });
});

/** Windows paths carry backslashes already; POSIX takes one inside the file name instead. */
const prefix = sep === "\\" ? "" : "proj\\";

const adapters: readonly {
  readonly name: string;
  readonly source: (root: string) => Source;
  readonly directory: readonly string[];
  readonly extension: string;
}[] = [
  {
    name: "claude",
    source: (root) => new ClaudeSource(root),
    directory: ["project"],
    extension: ".jsonl",
  },
  { name: "codex", source: (root) => new CodexSource(root), directory: [], extension: ".jsonl" },
  {
    name: "gemini",
    source: (root) => new GeminiSource(root),
    directory: ["project", "chats"],
    extension: ".json",
  },
  {
    name: "openclaw",
    source: (root) => new OpenClawSource([root]),
    directory: [],
    extension: ".jsonl",
  },
  { name: "pi", source: (root) => new PiSource(root), directory: [], extension: ".jsonl" },
];

describe.each(adapters)("$name session files", ({ source, directory: parts, extension }) => {
  it("names a session after the file, not the path before a backslash", async () => {
    directory = mkdtempSync(join(tmpdir(), "sessions-files-"));
    const path = join(directory, ...parts, `${prefix}abc${extension}`);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "");

    const files = await source(directory).files?.();

    expect(files?.map((entry) => entry.sessionId)).toEqual(["abc"]);
  });

  it("lets the event loop turn while it lists a large store", async () => {
    directory = mkdtempSync(join(tmpdir(), "sessions-files-"));
    for (let index = 0; index < MANY; index++) {
      const path = join(directory, ...parts, `${index}${extension}`);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, "");
    }
    let files: unknown[] | undefined;

    const turns = await turnsDuring(async () => {
      files = await source(directory ?? "").files?.();
    });

    expect(files).toHaveLength(MANY);
    expect(turns).toBeGreaterThan(1);
  });
});

/** The adapters whose store nests folders, so listing it walks a tree. */
const walkers = adapters.filter(({ name }) => ["claude", "codex", "pi"].includes(name));

describe.each(walkers)("$name store walk", ({ source, directory: parts }) => {
  it("lets the event loop turn between folders, before any stat", async () => {
    directory = mkdtempSync(join(tmpdir(), "sessions-files-"));
    for (let index = 0; index < MANY; index++) {
      mkdirSync(join(directory, ...parts, `folder-${index}`, "nested"), { recursive: true });
      writeFileSync(join(directory, ...parts, `folder-${index}`, "notes.txt"), "not a session");
    }
    let files: unknown[] | undefined;

    const turns = await turnsDuring(async () => {
      files = await source(directory ?? "").files?.();
    });

    expect(files).toEqual([]);
    expect(turns).toBeGreaterThan(1);
  });
});
