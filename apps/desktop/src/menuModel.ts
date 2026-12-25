/**
 * The menu bar's entire decision surface, as a pure function over plain data.
 *
 * This file is to main.ts what apps/streamdeck/src/actions/draw/*.ts is to the
 * action classes: everything about *which* rows exist, what they say and
 * whether they can be clicked is decided here, so main.ts is left with nothing
 * but the Electron calls that can only run inside a live main process.
 *
 * Nothing in here may import "electron".
 */

import type { Account, QuotaSnapshot } from "@siesta/core";

import { formatPercent, formatWait, formatWindow, UNKNOWN } from "./format.js";

/**
 * Everything a click can ask for. main.ts dispatches on these and nothing else.
 *
 * There is deliberately no "refresh": opening the menu refreshes, so a Refresh
 * row would be a button for something that already happened.
 */
export type MenuAction =
  | { type: "swap"; slug: string }
  | { type: "login"; slug?: string }
  | { type: "quit" };

export type MenuRow =
  /** A read-only line. Rendered disabled — macOS has no other way to say "not a button". */
  | { kind: "info"; id: string; label: string }
  /** One account: its name, its quota under it, and a tick if Claude Code is signed in to it. */
  | { kind: "account"; id: string; label: string; detail?: string; checked: boolean; action?: MenuAction }
  | { kind: "action"; id: string; label: string; action: MenuAction }
  | { kind: "separator" };

export type NamedRow = Exclude<MenuRow, { kind: "separator" }>;

export type MenuModel = {
  /** The text beside the clock. Never empty — the status item would collapse. */
  trayTitle: string;
  rows: MenuRow[];
};

export type MenuInput = {
  accounts: readonly Account[];
  activeSlug: string | null;
  /** `quotaRegistry.snapshotFor(slug)`; undefined before the account's first fetch. */
  snapshotFor: (slug: string) => QuotaSnapshot | undefined;
  /** Passed in rather than read, so the relative times are testable. */
  now: Date;
  /** Whether this macOS can draw a second line under a menu item. */
  subtitles: boolean;
};

/** macOS 14.4 brought menu item subtitles. */
export function supportsSubtitles(systemVersion: string): boolean {
  const [major = 0, minor = 0] = systemVersion.split(".").map(Number);
  return major > 14 || (major === 14 && minor >= 4);
}

type Status = "ok" | "signedOut" | "rateLimited";

function statusOf(snapshot: QuotaSnapshot | undefined, now: Date): Status {
  const until = snapshot?.cooldownUntil;
  if (until == null || until.getTime() <= now.getTime()) return "ok";
  return snapshot?.cooldownReason === "auth" ? "signedOut" : "rateLimited";
}

/** The line under an account's name. */
function detailOf(snapshot: QuotaSnapshot | undefined, now: Date): string {
  const status = statusOf(snapshot, now);
  // Deliberately no countdown here, unlike the rate-limit case. The auth backoff
  // is 30 minutes, but it is a verdict on the token that failed, not on us: a
  // refresh that finds a different credential drops it immediately. Showing
  // "retry in 27m" would be telling the user to wait for something they can end
  // right now by signing in.
  if (status === "signedOut") return "Signed out — click to sign in again";
  // perModel.opus and .sonnet are legacy — the API sends null for both now — so
  // Fable is the only per-model window worth showing. A window the account
  // doesn't have is left out: the API can answer with no 5h window at all (seen
  // in December 2026), and "5h —" on every line would read as something broken.
  const parts = [
    formatWindow("5h", snapshot?.fiveHour, now),
    formatWindow("7d", snapshot?.sevenDay, now),
    formatWindow("Fable", snapshot?.perModel.fable, now),
  ].filter((part) => part !== "");
  if (parts.length === 0) parts.push("No data yet");
  if (status === "rateLimited") {
    const wait = formatWait(snapshot?.cooldownUntil, now);
    parts.push(wait ? `rate limited, retry in ${wait}` : "rate limited");
  }
  return parts.join(" · ");
}

function accountRow(account: Account, input: MenuInput): MenuRow {
  const { activeSlug, snapshotFor, now, subtitles } = input;
  const snapshot = snapshotFor(account.slug);
  const active = account.slug === activeSlug;
  const detail = detailOf(snapshot, now);
  const action: MenuAction | undefined =
    statusOf(snapshot, now) === "signedOut"
      ? { type: "login", slug: account.slug }
      : active
        ? undefined // already there; the tick says so
        : { type: "swap", slug: account.slug };
  return {
    kind: "account",
    id: `account:${account.slug}`,
    label: subtitles ? account.displayName : `${account.displayName} — ${detail}`,
    detail: subtitles ? detail : undefined,
    checked: active,
    action,
  };
}

/**
 * The text beside the clock: the 5h window, which is the one that runs out while
 * you work — or, for an account that isn't given one, the weekly window, labelled
 * so that the two can't be mistaken for each other.
 */
function titleFor(snapshot: QuotaSnapshot | undefined, now: Date): string {
  // While signed out the cached percentage is the last thing we knew, not the
  // current truth, and the menu bar is exactly where a stale number goes
  // unquestioned. "—" is the prompt to open the menu and find out why.
  if (statusOf(snapshot, now) === "signedOut") return UNKNOWN;
  if (snapshot?.fiveHour) return formatPercent(snapshot.fiveHour.utilization);
  if (snapshot?.sevenDay) return `7d ${formatPercent(snapshot.sevenDay.utilization)}`;
  return UNKNOWN;
}

export function buildMenuModel(input: MenuInput): MenuModel {
  const { accounts, activeSlug, snapshotFor, now } = input;
  const rows: MenuRow[] = accounts.map((account) => accountRow(account, input));
  if (rows.length === 0) rows.push({ kind: "info", id: "empty", label: "No accounts yet" });

  rows.push({ kind: "separator" });
  rows.push({ kind: "action", id: "login", label: "Log in to Claude…", action: { type: "login" } });

  rows.push({ kind: "separator" });
  // No Refresh row. Opening the menu already is one, and a timer keeps the
  // numbers current between opens — so the button would only ever be pressed to
  // repeat something the click already did, and the 5s floor would swallow it.
  rows.push({ kind: "action", id: "quit", label: "Quit Siesta", action: { type: "quit" } });

  const current = activeSlug != null ? snapshotFor(activeSlug) : undefined;
  return { trayTitle: titleFor(current, now), rows };
}

/**
 * Every row that can be addressed.
 *
 * For resolving a click, which main.ts does by `id` against the state at the time
 * of the click rather than the state the menu was built from: an account can be
 * signed out or removed by the other siesta app while the menu is open.
 */
export function namedRows(rows: readonly MenuRow[]): NamedRow[] {
  return rows.filter((row): row is NamedRow => row.kind !== "separator");
}
