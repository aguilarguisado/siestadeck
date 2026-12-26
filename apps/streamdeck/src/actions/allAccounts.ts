import {
  action,
  type DidReceiveSettingsEvent,
  type KeyAction,
  type KeyDownEvent,
  type SendToPluginEvent,
  SingletonAction,
  type WillAppearEvent,
  type WillDisappearEvent,
} from "@elgato/streamdeck";

import { accountsService, quotaRegistry, type QuotaSnapshot } from "@siesta/core";

import { handleAccountDatasource } from "../piDatasources.js";
import { toImageUri } from "../render/rasterize.js";
import type { MeterWindow } from "../render/svg.js";
import { type AccountsPage, drawAllAccounts, pickAccounts } from "./draw/allAccounts.js";

/** `group` is a group id; empty or absent means every account. */
type Settings = { window?: MeterWindow; group?: string; page?: AccountsPage };

type Visible = { action: KeyAction<Settings>; settings: Settings };

/** Same default as the other quota keys; the idle gate applies here too. */
const AUTO_REFRESH_MS = 15 * 60_000;

const isActive = (slug: string) => accountsService.isActive(slug);

/** Every account's quota on one key. Pressing it brings them all up to date. */
@action({ UUID: "io.github.aguilarguisado.siestadeck.all-accounts" })
export class AllAccounts extends SingletonAction<Settings> {
  private visible = new Map<string, Visible>();

  constructor() {
    super();
    quotaRegistry.on("snapshot", (snap: QuotaSnapshot) => {
      if (snap.slug == null) return; // the active account's untagged duplicate
      this.drawAll();
    });
    accountsService.on("changed", () => {
      // An account coming, going or being switched to can change which ones fit.
      for (const v of this.visible.values()) this.keepCurrent(v);
      this.drawAll();
    });
  }

  override async onWillAppear(ev: WillAppearEvent<Settings>): Promise<void> {
    if (!ev.action.isKey()) return;
    const visible: Visible = { action: ev.action, settings: ev.payload.settings };
    this.visible.set(ev.action.id, visible);
    await ev.action.setTitle("");
    await this.draw(visible);
    this.keepCurrent(visible);
  }

  override onWillDisappear(ev: WillDisappearEvent<Settings>): void {
    this.visible.delete(ev.action.id);
    quotaRegistry.releaseAutoRefresh(ev.action.id);
  }

  override async onDidReceiveSettings(ev: DidReceiveSettingsEvent<Settings>): Promise<void> {
    const visible = this.visible.get(ev.action.id);
    if (!visible) return;
    visible.settings = ev.payload.settings;
    await this.draw(visible);
    this.keepCurrent(visible);
  }

  override onKeyDown(_ev: KeyDownEvent<Settings>): void {
    void quotaRegistry.refreshAll();
  }

  override async onSendToPlugin(ev: SendToPluginEvent<{ event?: string }, Settings>): Promise<void> {
    await handleAccountDatasource(ev);
  }

  /** Poll the accounts this key has room for, not the ones it only counts. */
  private keepCurrent({ action: key, settings }: Visible): void {
    if (!this.visible.has(key.id)) return; // gone while its first image was being drawn
    const { shown } = pickAccounts(this.accountsFor(settings), isActive, settings.page);
    quotaRegistry.requestAutoRefresh(key.id, AUTO_REFRESH_MS, { slugs: shown.map((a) => a.slug) });
  }

  private accountsFor({ group }: Settings) {
    return accountsService.list(group || undefined);
  }

  private drawAll(): void {
    for (const v of this.visible.values()) void this.draw(v);
  }

  private async draw({ action: key, settings }: Visible): Promise<void> {
    const { svg } = drawAllAccounts({
      accounts: this.accountsFor(settings),
      snapshotFor: (slug) => quotaRegistry.snapshotFor(slug),
      isActive,
      window: settings.window,
      page: settings.page,
    });
    await key.setImage(await toImageUri(svg));
  }
}
