import { type AccountsRow, MAX_ACCOUNT_ROWS, type MeterWindow, renderAccountsTile } from "../../render/svg.js";
import type { QuotaSnapshot } from "@siesta/core";
import { windowOf } from "./quotaMeter.js";

/**
 * Which accounts a key shows, as its Property Inspector saves it: `"1"` is the
 * first four, `"2"` the four after those, and empty or absent the first four
 * with room made for the ones in use.
 */
export type AccountsPage = "" | "1" | "2";

/**
 * The accounts that go on the key, and how many are left over.
 *
 * Only the automatic choice makes room for an account in use. The numbered pages
 * are meant to sit side by side, and there an account moved onto the first key
 * would push another one off both.
 */
export function pickAccounts<T extends { slug: string }>(
  accounts: readonly T[],
  isActive: (slug: string) => boolean,
  page: AccountsPage = "",
): { shown: T[]; hidden: number } {
  if (page) {
    const end = Number(page) * MAX_ACCOUNT_ROWS;
    const shown = accounts.slice(end - MAX_ACCOUNT_ROWS, end);
    return { shown, hidden: Math.max(0, accounts.length - end) };
  }
  const inUse = accounts.filter((a) => isActive(a.slug));
  const others = accounts.filter((a) => !isActive(a.slug));
  const chosen = new Set([...inUse, ...others].slice(0, MAX_ACCOUNT_ROWS));
  // Filtered rather than taken as they come, so the rows keep the usual order.
  return { shown: accounts.filter((a) => chosen.has(a)), hidden: accounts.length - chosen.size };
}

export type AllAccountsDrawInput = {
  accounts: readonly { slug: string; displayName: string; color: string }[];
  snapshotFor: (slug: string) => QuotaSnapshot | undefined;
  isActive: (slug: string) => boolean;
  window?: MeterWindow;
  page?: AccountsPage;
  now?: number;
};

/**
 * Weekly, where the Quota Meter defaults to 5h: this key answers "which account
 * has room left", and an account that is not in use has no 5h window running.
 */
export const DEFAULT_ACCOUNTS_WINDOW: MeterWindow = "7d";

export function drawAllAccounts({
  accounts,
  snapshotFor,
  isActive,
  window = DEFAULT_ACCOUNTS_WINDOW,
  page,
  now = Date.now(),
}: AllAccountsDrawInput): { svg: string } {
  const { shown, hidden } = pickAccounts(accounts, isActive, page);
  const rows = shown.map((account): AccountsRow => {
    const snap = snapshotFor(account.slug);
    return {
      name: account.displayName,
      color: account.color,
      active: isActive(account.slug),
      utilization: windowOf(snap, window)?.utilization ?? null,
      signedOut: snap?.cooldownReason === "auth" && (snap.cooldownUntil?.getTime() ?? 0) > now,
    };
  });
  // A second page is there for the account that hasn't been added yet, so it says
  // which one it is waiting for.
  const empty = accounts.length === 0 ? "no accounts" : "no 5th account";
  return { svg: renderAccountsTile({ rows, hidden, label: window.toUpperCase(), empty }) };
}
