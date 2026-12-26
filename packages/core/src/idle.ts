import fs from "node:fs/promises";
import path from "node:path";

import { projectsDir as PROJECTS_DIR } from "./paths.js";

/**
 * Idle check used to gate automatic polling: `true` when no session transcript
 * has been written within `thresholdMs`.
 *
 * It has to look at the transcripts themselves. This used to be a single
 * `stat` of `~/.claude/projects`, on the belief that a directory's mtime moves
 * when anything inside it does. It moves only when a direct child is added or
 * removed — here, when a *new project* appears — so a full day of work in
 * folders Claude already knew read as idle, and the polling this gates quietly
 * stopped. The walk ends at the first recent transcript, so it is at its
 * cheapest exactly when Claude Code is busy.
 *
 * Returns `false` when the projects folder can't be read: on a fresh
 * install we would rather spend a request than suppress a legitimate one.
 */
export async function isClaudeIdle(thresholdMs: number): Promise<boolean> {
  const cutoff = Date.now() - thresholdMs;
  let projects: string[];
  try {
    projects = await fs.readdir(PROJECTS_DIR);
  } catch {
    return false;
  }
  for (const project of projects) {
    if (await hasTranscriptSince(path.join(PROJECTS_DIR, project), cutoff)) return false;
  }
  return true;
}

async function hasTranscriptSince(dir: string, cutoff: number): Promise<boolean> {
  let files: string[];
  try {
    files = await fs.readdir(dir);
  } catch {
    return false; // a stray file, or a project removed mid-walk
  }
  for (const file of files) {
    if (!file.endsWith(".jsonl")) continue;
    try {
      if ((await fs.stat(path.join(dir, file))).mtimeMs >= cutoff) return true;
    } catch {
      // removed between the readdir and the stat
    }
  }
  return false;
}
