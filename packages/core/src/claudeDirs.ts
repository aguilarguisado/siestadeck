import path from "node:path";

import { projectsDir } from "./paths.js";

/**
 * Where Claude Code is keeping sessions on this machine: `~/.claude/projects`,
 * plus the same folder inside every account group's own config directory.
 *
 * `accountsService` says here how to find the group directories, and the two file-reading modules (`idle.ts`, `activeSession.ts`)
 * read them back. It is a module of its own so that neither has to import
 * `accounts.ts`, and with it the keychain, just to learn where to look.
 */
let groupConfigDirs: () => readonly string[] = () => [];

/** A function, not a list: groups come and go in a registry edited in place. */
export function setGroupConfigDirs(dirs: () => readonly string[]): void {
  groupConfigDirs = dirs;
}

export function allProjectsDirs(): string[] {
  return [projectsDir, ...groupConfigDirs().map((dir) => path.join(dir, "projects"))];
}
