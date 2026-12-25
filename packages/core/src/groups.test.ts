import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs/promises";

// The files a group is made of are covered in accountGroups.test.ts. This is the
// one part that talks to another program.
const { spawnMock } = vi.hoisted(() => ({ spawnMock: vi.fn() }));
vi.mock("node:child_process", () => ({ spawn: spawnMock }));

const { claudeSeesLogin, shellQuote } = await import("./groups.js");

function answers(stdout: string | null) {
  spawnMock.mockImplementation(() => {
    const proc = Object.assign(new EventEmitter(), { stdout: new EventEmitter() });
    setImmediate(() => {
      if (stdout == null) return proc.emit("error", new Error("ENOENT"));
      proc.stdout.emit("data", stdout);
      proc.emit("close", 1);
    });
    return proc;
  });
}

beforeEach(() => {
  spawnMock.mockReset();
  vi.spyOn(fs, "lstat").mockResolvedValue({} as Awaited<ReturnType<typeof fs.lstat>>);
});
afterEach(() => void vi.restoreAllMocks());

describe("claudeSeesLogin", () => {
  it("asks Claude Code about that directory and passes on the answer", async () => {
    answers('{"loggedIn": true}');
    expect(await claudeSeesLogin("/tmp/.claude-work")).toBe(true);
    const [, args, opts] = spawnMock.mock.calls[0]!;
    expect(args).toEqual(["auth", "status"]);
    expect(opts.env.CLAUDE_CONFIG_DIR).toBe("/tmp/.claude-work");
    // Signed out exits non-zero and is still an answer.
    answers('{"loggedIn": false}');
    expect(await claudeSeesLogin("/tmp/.claude-work")).toBe(false);
  });

  it("has no opinion when Claude Code can't be found, started or understood", async () => {
    answers(null);
    expect(await claudeSeesLogin("/tmp/x")).toBeNull();
    answers("not json");
    expect(await claudeSeesLogin("/tmp/x")).toBeNull();
    answers("{}");
    expect(await claudeSeesLogin("/tmp/x")).toBeNull();
    vi.spyOn(fs, "lstat").mockRejectedValue(new Error("ENOENT"));
    expect(await claudeSeesLogin("/tmp/x")).toBeNull();
  });
});

describe("shellQuote", () => {
  it("survives a quote in the path", () => {
    expect(shellQuote("/Users/o'brien/.claude-x")).toBe(`'/Users/o'\\''brien/.claude-x'`);
  });
});
