/**
 * What the app says before it does something to sessions the user may have open,
 * and after it has made something they need to know the name of. Pure text; the
 * dialogs themselves are in main.ts.
 */

import type { GroupInput } from "./menuModel.js";

export type Message = { message: string; detail: string };
export type Question = Message & { confirm: string };

/** Asked once, when a group is created: it decides what goes in its folder. */
export function askSharing(name: string): Message & { options: readonly [share: string, empty: string] } {
  return {
    message: `Should ${name} use your setup?`,
    detail: [
      "Share: it uses the settings, CLAUDE.md, skills, plugins, hooks and MCP servers you already have.",
      "Start empty: it has none of them, and what you set up in it stays in it.",
      "Its account, sessions and history are its own either way.",
    ].join("\n\n"),
    options: ["Share", "Start empty"],
  };
}

export function confirmMove(
  groups: readonly GroupInput[],
  slug: string,
  toId: string,
): Question | null {
  const from = groups.find((g) => g.accounts.some((a) => a.slug === slug));
  const to = groups.find((g) => g.id === toId);
  const account = from?.accounts.find((a) => a.slug === slug);
  if (!from || !to || !account || from === to) return null;
  const name = account.displayName;
  return {
    message: `Move ${name} to ${to.name}?`,
    detail: [
      from.activeSlug === slug && from.accounts.length > 1
        ? `${from.name} will switch to its next account.`
        : null,
      // Not politeness: a login can be renewed once, so whichever of the two
      // directories renews first signs the other one out.
      `Close any session in ${from.name} that is still using ${name}. If one stays open, it can sign ${name} out in ${to.name}.`,
    ]
      .filter(Boolean)
      .join("\n\n"),
    confirm: "Move",
  };
}

export function confirmRemove(groups: readonly GroupInput[], groupId: string): Question | null {
  const group = groups.find((g) => g.id === groupId);
  const main = groups.find((g) => g.isMain);
  if (!group || !main || group === main) return null;
  return {
    message: `Remove ${group.name}?`,
    detail: `Its accounts go back to ${main.name}, and sessions open in it are signed out. The history of those sessions stays in ~/.claude-${group.id}.`,
    confirm: "Remove",
  };
}

export function groupCreated(name: string, command: string | null, share: boolean): Message {
  return {
    message: `${name} is ready`,
    detail: [
      command != null
        ? `Type ${command.split("/").at(-1)} in any terminal to open a session in it.`
        : `Its command name was already taken by another program, so open its sessions from this menu.`,
      share
        ? "It shares your settings, skills, plugins and hooks. Its sessions and history are its own."
        : "It shares nothing with your other sessions: no settings, instructions, skills, plugins or MCP servers.",
      "To give it an account, use Account groups or Log in to in this menu.",
    ].join("\n\n"),
  };
}

/** Shown when Claude Code can't see the login that was just written for it. */
export function loginNotSeen(groupName: string): Message {
  return {
    message: `Claude Code doesn't see the account in ${groupName}`,
    detail: `The account was moved, but Claude Code reports that ${groupName} is signed out. Use Log in to ▸ ${groupName} to sign in there directly.`,
  };
}
