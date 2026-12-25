import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

// Real folders rather than a mocked stat: the bug this module had was a wrong
// belief about what the filesystem reports, which a mock would have repeated.
const { root } = vi.hoisted(() => ({ root: { current: "" } }));
vi.mock("./paths.js", () => ({
  get projectsDir() {
    return `${root.current}/main/projects`;
  },
}));

const { isClaudeIdle } = await import("./idle.js");
const { setGroupConfigDirs } = await import("./claudeDirs.js");

const MINUTE = 60_000;
const THRESHOLD = 20 * MINUTE;

async function transcript(configDir: string, project: string, ageMs: number, name = "s.jsonl") {
  const dir = path.join(root.current, configDir, "projects", project);
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, name);
  await fs.writeFile(file, "{}\n");
  const at = new Date(Date.now() - ageMs);
  await fs.utimes(file, at, at);
}

/** Age every folder, so only the transcripts can say anything is recent. */
async function ageFolders(configDir: string) {
  const projects = path.join(root.current, configDir, "projects");
  const old = new Date(Date.now() - 24 * 60 * MINUTE);
  for (const p of await fs.readdir(projects)) await fs.utimes(path.join(projects, p), old, old);
  await fs.utimes(projects, old, old);
}

beforeEach(async () => {
  root.current = await fs.mkdtemp(path.join(os.tmpdir(), "siesta-idle-"));
});

afterEach(async () => {
  setGroupConfigDirs(() => []);
  await fs.rm(root.current, { recursive: true, force: true });
});

describe("isClaudeIdle", () => {
  it("sees work in a project that already existed, whose folders have not changed", async () => {
    await transcript("main", "old-project", MINUTE);
    await ageFolders("main");
    expect(await isClaudeIdle(THRESHOLD)).toBe(false);
  });

  it("is idle when every transcript is older than the threshold", async () => {
    await transcript("main", "a", 30 * MINUTE);
    await transcript("main", "b", 90 * MINUTE);
    expect(await isClaudeIdle(THRESHOLD)).toBe(true);
  });

  it("counts a session running in another account group", async () => {
    await transcript("main", "a", 90 * MINUTE);
    await transcript("work", "b", MINUTE);
    expect(await isClaudeIdle(THRESHOLD)).toBe(true);
    setGroupConfigDirs(() => [path.join(root.current, "work")]);
    expect(await isClaudeIdle(THRESHOLD)).toBe(false);
  });

  it("ignores files that are not transcripts, and stray files among the projects", async () => {
    await transcript("main", "a", MINUTE, "notes.txt");
    await fs.writeFile(path.join(root.current, "main", "projects", ".DS_Store"), "");
    expect(await isClaudeIdle(THRESHOLD)).toBe(true);
  });

  it("is not idle when there is no projects folder to judge by", async () => {
    expect(await isClaudeIdle(THRESHOLD)).toBe(false);
  });
});
