import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

import { credentialStore } from "./credentialStore.js";
import { claudeCredentialsJson } from "./paths.js";
import { isMac, isWindows } from "./platform.js";

export const CLAUDE_KEYCHAIN_SERVICE = "Claude Code-credentials";

/**
 * Whatever Claude Code keeps in its credential entry. `claudeAiOauth` is the
 * account's login. Anything beside it — `mcpOAuth`, the sign-ins of MCP servers
 * — belongs to the config directory, not to the account, so it must survive a
 * change of account and must not follow an account into another directory.
 */
export type ClaudeCredentials = {
  claudeAiOauth: {
    accessToken: string;
    refreshToken: string;
    expiresAt: number;
    scopes: string[];
    subscriptionType: "max" | "pro" | string;
    rateLimitTier: string;
  };
  [other: string]: unknown;
};

/**
 * The keychain entry a Claude Code session running with
 * `CLAUDE_CONFIG_DIR=configDir` reads. `null` is the default directory.
 *
 * The docs say the entry is keyed to the directory but not how. The rule is the
 * first 8 hex digits of the SHA-256 of the variable's exact text, confirmed
 * against 2.1.355 by writing an entry under this name and asking
 * `claude auth status`. "Exact text" is the catch: a trailing slash or a `~`
 * names a different entry, so `configDir` has to be the very string the group's
 * launch command exports. If Claude Code ever changes the rule, a group reads as
 * signed out — `claudeSeesLogin` in groups.ts exists to say so out loud.
 */
export function claudeKeychainService(configDir: string | null): string {
  if (configDir == null) return CLAUDE_KEYCHAIN_SERVICE;
  const hash = createHash("sha256").update(configDir.normalize("NFC")).digest("hex");
  return `${CLAUDE_KEYCHAIN_SERVICE}-${hash.slice(0, 8)}`;
}

function windowsCredentialsFile(configDir: string | null): string {
  return configDir == null ? claudeCredentialsJson : path.join(configDir, ".credentials.json");
}

export async function readGenericPassword(
  service: string,
  account?: string,
): Promise<string> {
  return credentialStore.read(service, account);
}

export async function writeGenericPassword(
  service: string,
  account: string,
  password: string,
): Promise<void> {
  return credentialStore.write(service, account, password);
}

// On macOS, Claude Code's own credentials live in a keychain entry per config
// directory. On Windows, Claude Code persists them at
// `<config dir>\.credentials.json` as plaintext JSON (subject to change as
// Anthropic updates the CLI — verify before relying on this for swap).
export async function readClaudeCredentials(
  configDir: string | null = null,
): Promise<ClaudeCredentials> {
  let raw: string;
  if (isMac) {
    raw = await credentialStore.read(claudeKeychainService(configDir));
  } else if (isWindows) {
    raw = await fs.readFile(windowsCredentialsFile(configDir), "utf8");
  } else {
    throw new Error(`Reading Claude credentials is not supported on ${process.platform}`);
  }
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error("Could not parse Claude Code credentials JSON");
  }
}

// Snapshot the current Claude credentials in whatever form they're stored.
// Used as a baseline for the post-`claude auth login` change detector.
export async function snapshotClaudeCredentials(
  configDir: string | null = null,
): Promise<string | null> {
  try {
    if (isMac) return await credentialStore.read(claudeKeychainService(configDir));
    if (isWindows) return await fs.readFile(windowsCredentialsFile(configDir), "utf8");
    return null;
  } catch {
    return null;
  }
}

// Write a fresh credential blob back to wherever Claude Code reads from.
// macOS: keychain entry with `add-generic-password -U` (atomic update).
// Windows: overwrite the JSON file. (`security` writes are in-place; the
// Windows version is best-effort and may race with a running `claude` CLI.)
export async function writeClaudeCredentials(
  account: string,
  payload: string,
  configDir: string | null = null,
): Promise<void> {
  if (isMac) {
    await credentialStore.write(claudeKeychainService(configDir), account, payload);
    return;
  }
  if (isWindows) {
    await fs.writeFile(windowsCredentialsFile(configDir), payload, { encoding: "utf8" });
    return;
  }
  throw new Error(`Writing Claude credentials is not supported on ${process.platform}`);
}

/**
 * Sign a group's config directory out, leaving nothing behind that could redeem
 * the account's refresh token a second time.
 *
 * Takes a directory, never `null`: the default one is where plain `claude`
 * signs in, and nothing in siesta has a reason to empty it.
 */
export async function clearClaudeCredentials(configDir: string): Promise<void> {
  if (isMac) {
    await credentialStore.remove(claudeKeychainService(configDir));
    return;
  }
  if (isWindows) {
    await fs.rm(windowsCredentialsFile(configDir), { force: true });
    return;
  }
  throw new Error(`Clearing Claude credentials is not supported on ${process.platform}`);
}
