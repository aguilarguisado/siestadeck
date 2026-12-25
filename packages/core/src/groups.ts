import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { readJsonOr } from "./atomicJson.js";
import { claudeHome, claudeStateJson, groupCommandPath } from "./paths.js";

/**
 * The files behind an account group: its Claude Code config directory, and the
 * `claude-<group>` command that opens a session in it. Which accounts are in
 * which group is `accounts.ts`'s business; nothing here reads the registry.
 */

/**
 * What a group shares with `~/.claude`, by link — so a setting changed or a
 * skill added in either place is there in both. Everything not listed stays the
 * group's own: `projects/` (sessions and auto-memory), `history.jsonl`, todos.
 * A group created to share nothing gets none of it.
 */
const SHARED = [
  "settings.json",
  "keybindings.json",
  "skills",
  "commands",
  "agents",
  "rules",
  "plugins",
  "hooks",
  "output-styles",
  "workflows",
] as const;

async function exists(file: string): Promise<boolean> {
  try {
    await fs.lstat(file);
    return true;
  } catch {
    return false;
  }
}

/** Brings the user's own instructions into a group that shares them. */
const MEMORY_IMPORT = "@~/.claude/CLAUDE.md";

/** Whether anything in `configDir` leads back to `~/.claude`. */
async function sharesWithMain(configDir: string): Promise<boolean> {
  for (const name of SHARED) {
    const target = await fs.readlink(path.join(configDir, name)).catch(() => null);
    if (target != null && path.resolve(configDir, target).startsWith(claudeHome + path.sep)) return true;
  }
  const memory = await fs.readFile(path.join(configDir, "CLAUDE.md"), "utf8").catch(() => "");
  return memory.includes(MEMORY_IMPORT);
}

/**
 * Create a group's config directory, or complete one that already exists.
 *
 * With `share` off it starts with nothing of the user's: no links, no
 * instructions, no MCP servers. Claude Code reads its personal configuration only
 * from the directory it is given, so leaving it out is all the isolation takes.
 *
 * Only ever adds. A group that is removed keeps its directory, and someone who
 * followed Claude Code's own multi-account advice may already have a
 * `~/.claude-work` of their own — in both cases what is there is their history
 * and their settings, and it wins over anything we would have put there. Which
 * is why a directory that already shares is refused when `share` is off: adding
 * nothing to it would leave it sharing, under a name that says it doesn't.
 */
export async function prepareGroupDir(configDir: string, { share }: { share: boolean }): Promise<void> {
  if (!share && (await sharesWithMain(configDir))) {
    throw new Error(
      `~/${path.basename(configDir)} is left over from an earlier group that shared your setup. Pick another name, or delete that folder first.`,
    );
  }
  await fs.mkdir(configDir, { recursive: true, mode: 0o700 });
  if (share) await linkShared(configDir);

  // .claude.json can't be linked: Claude Code keeps per-project state and the
  // signed-in identity in it, which is precisely what a group must not share. So
  // it starts as a copy of the two things worth having — the MCP servers, and
  // not being shown the welcome screens again. 0600 because an MCP server's
  // configuration can carry an API key.
  const state = path.join(configDir, ".claude.json");
  if (!(await exists(state))) {
    const main = await readJsonOr<Record<string, unknown>>(claudeStateJson, {});
    const seed: Record<string, unknown> = { hasCompletedOnboarding: true };
    for (const key of share ? ["lastOnboardingVersion", "mcpServers"] : ["lastOnboardingVersion"]) {
      if (main[key] !== undefined) seed[key] = main[key];
    }
    await fs.writeFile(state, `${JSON.stringify(seed, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  }
}

async function linkShared(configDir: string): Promise<void> {
  for (const name of SHARED) {
    const source = path.join(claudeHome, name);
    const link = path.join(configDir, name);
    if ((await exists(link)) || !(await exists(source))) continue;
    await fs.symlink(source, link);
  }

  // An import rather than a link: with CLAUDE_CONFIG_DIR set, Claude Code no
  // longer loads ~/.claude/CLAUDE.md, and this line is what its changelog says
  // to put here instead.
  const memory = path.join(configDir, "CLAUDE.md");
  if ((await exists(path.join(claudeHome, "CLAUDE.md"))) && !(await exists(memory))) {
    await fs.writeFile(memory, `${MEMORY_IMPORT}\n`);
  }
}

/** Marks a command file as ours, and so as one we may replace or delete. */
const COMMAND_MARKER = "# Created by siesta";

/** Quote for a POSIX shell. */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Write `~/.local/bin/claude-<id>`. Returns its path, or null when a file we did
 * not create is already using the name — that one is left alone.
 */
export async function writeGroupCommand(id: string, configDir: string): Promise<string | null> {
  const file = groupCommandPath(id);
  if (!(await isOurs(file))) return null;
  const script = [
    "#!/bin/sh",
    `${COMMAND_MARKER}: Claude Code signed in to the "${id}" account group.`,
    `export CLAUDE_CONFIG_DIR=${shellQuote(configDir)}`,
    `exec claude "$@"`,
    "",
  ].join("\n");
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, script, { mode: 0o755 });
  return file;
}

export async function removeGroupCommand(id: string): Promise<void> {
  const file = groupCommandPath(id);
  if (await isOurs(file)) await fs.rm(file, { force: true });
}

/** True when `file` is free, or holds a command siesta wrote. */
async function isOurs(file: string): Promise<boolean> {
  try {
    return (await fs.readFile(file, "utf8")).includes(COMMAND_MARKER);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT";
  }
}

/** Where the CLI usually is. An app started from Finder has no useful PATH. */
const CLAUDE_BINARIES = [
  path.join(os.homedir(), ".local", "bin", "claude"),
  "/opt/homebrew/bin/claude",
  "/usr/local/bin/claude",
];
const STATUS_TIMEOUT_MS = 15_000;

/**
 * Ask Claude Code itself whether it finds a login in `configDir`; null when it
 * can't be asked.
 *
 * This is the check on `claudeKeychainService`, whose naming rule is observed
 * rather than documented. If a Claude Code update changes it, siesta would go on
 * writing logins into an entry nobody reads, with every step reporting success.
 */
export async function claudeSeesLogin(configDir: string): Promise<boolean | null> {
  for (const binary of CLAUDE_BINARIES) {
    if (!(await exists(binary))) continue;
    const out = await capture(binary, ["auth", "status"], {
      ...process.env,
      CLAUDE_CONFIG_DIR: configDir,
    });
    try {
      const status = JSON.parse(out) as { loggedIn?: unknown };
      return typeof status.loggedIn === "boolean" ? status.loggedIn : null;
    } catch {
      return null;
    }
  }
  return null;
}

function capture(command: string, args: string[], env: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolve) => {
    // Exit status is ignored: `auth status` exits non-zero when signed out and
    // still prints the answer. A process that never starts prints nothing.
    const proc = spawn(command, args, {
      env,
      stdio: ["ignore", "pipe", "ignore"],
      timeout: STATUS_TIMEOUT_MS,
    });
    let out = "";
    proc.stdout.on("data", (chunk) => (out += String(chunk)));
    proc.on("error", () => resolve(""));
    proc.on("close", () => resolve(out));
  });
}
