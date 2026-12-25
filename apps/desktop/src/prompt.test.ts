import { beforeEach, describe, expect, it, vi } from "vitest";

const { execFileMock } = vi.hoisted(() => ({ execFileMock: vi.fn() }));
vi.mock("node:child_process", () => ({ execFile: execFileMock }));

const { askForText } = await import("./prompt.js");

type Done = (err: Error | null, stdout: string) => void;
const answer = (err: Error | null, stdout: string) =>
  execFileMock.mockImplementation((_file: string, _args: string[], done: Done) => done(err, stdout));

beforeEach(() => void execFileMock.mockReset());

describe("askForText", () => {
  it("returns what was typed, and null for a cancel or nothing at all", async () => {
    answer(null, " Work \n");
    expect(await askForText("t", "m")).toBe("Work");
    answer(new Error("User canceled."), "");
    expect(await askForText("t", "m")).toBeNull();
    answer(null, "\n");
    expect(await askForText("t", "m")).toBeNull();
  });

  it("passes the words as arguments, never as part of the script", async () => {
    answer(null, "x");
    await askForText('a" & (do shell script "x")', "m");
    const [, args] = execFileMock.mock.calls[0]!;
    expect(args[1]).not.toContain("do shell script");
    expect(args.slice(2)).toEqual(['a" & (do shell script "x")', "m"]);
  });
});
