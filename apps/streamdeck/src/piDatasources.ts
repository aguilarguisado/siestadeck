import streamDeck from "@elgato/streamdeck";

import { accountsService } from "@siesta/core";

import { groupChoice } from "./accountChoice.js";

type DatasourceRequest = { event?: string; isRefresh?: boolean };

export type DatasourceItem = { value: string; label: string; disabled?: boolean };

/** Every saved account, with a dot on the ones in use. */
function accountItems(): DatasourceItem[] {
  return accountsService.list().map((acct) => ({
    value: acct.slug,
    label: `${acct.displayName}${accountsService.isActive(acct.slug) ? " ●" : ""}`,
  }));
}

/**
 * The dropdowns a Property Inspector can ask for, by the name it asks with. Keys
 * persist the `value`s, so those are a stored format: "" means the default.
 */
const DATASOURCES: Record<string, () => DatasourceItem[]> = {
  getAccounts: accountItems,

  /** Whose quota a meter shows: whoever is active, here or in a group, or one account. */
  getAccountsIncludingActive: () => [
    { value: "", label: "Active account" },
    ...accountsService
      .groups()
      .filter((g) => !g.isMain)
      .map((g) => ({ value: groupChoice(g.id), label: `Active account in ${g.name}` })),
    ...accountItems(),
  ],

  /** Which group a key rotates. */
  getGroups: () =>
    accountsService.groups().map((g) => ({ value: g.isMain ? "" : g.id, label: g.name })),

  /** Which accounts an overview lists. Main needs its own value here, "" being everyone. */
  getGroupsIncludingAll: () => [
    { value: "", label: "All accounts" },
    ...accountsService.groups().map((g) => ({ value: g.id, label: `Only ${g.name}` })),
  ],
};

/**
 * Inspect an incoming sendToPlugin event and reply with the dropdown's options if
 * the PI is asking for them. Returns true if handled. Safe to call from any
 * action's onSendToPlugin handler.
 */
export async function handleAccountDatasource(ev: {
  payload: unknown;
}): Promise<boolean> {
  const payload = ev.payload as DatasourceRequest | null | undefined;
  if (!payload || typeof payload !== "object") return false;
  const event = payload.event;
  if (event == null || !Object.hasOwn(DATASOURCES, event)) return false;
  await streamDeck.ui.sendToPropertyInspector({ event, items: DATASOURCES[event]!() });
  return true;
}
