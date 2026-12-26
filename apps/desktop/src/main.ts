/**
 * siesta — macOS menu bar app.
 *
 * There is no renderer process. No BrowserWindow, no HTML, no preload, no IPC:
 * the menu is a real NSMenu built by Electron's Menu.buildFromTemplate, and
 * @siesta/core runs directly in this process exactly as it does inside the
 * Stream Deck plugin's host.
 *
 * This file is Electron glue and nothing else. Every decision about what the
 * menu says lives in menuModel.ts, which is pure and tested; if you find
 * yourself writing an `if` about quota here, it belongs over there.
 *
 * The rule inherited from the plugin: this is a stateless renderer. It never
 * fetches, polls or reads a file. It subscribes to service snapshots and
 * rebuilds a menu.
 */

import path from "node:path";

import { app, dialog, Menu, nativeImage, powerMonitor, Tray } from "electron";
import type { MenuItemConstructorOptions, NativeImage } from "electron";
import { accountsService, openTerminalWithCommand, quotaRegistry, setLogger } from "@siesta/core";
import type { QuotaSnapshot } from "@siesta/core";

import {
  askSharing,
  confirmMove,
  confirmRemove,
  groupCreated,
  loginNotSeen,
  type Message,
  type Question,
} from "./confirm.js";
import { formatPercent } from "./format.js";
import {
  buildMenuModel,
  namedRows,
  supportsSubtitles,
  type GroupInput,
  type MenuAction,
  type MenuModel,
  type MenuRow,
} from "./menuModel.js";
import { askForText } from "./prompt.js";

const log = {
  info: (m: string) => console.info(`siesta: ${m}`),
  warn: (m: string) => console.warn(`siesta: ${m}`),
  error: (m: string) => console.error(`siesta: ${m}`),
};

// Bind the core's log sink before anything in @siesta/core runs. The default
// sink is a no-op, so anything logged before this line is dropped silently.
// Unlike the Stream Deck host, console is safe here: that host speaks the
// plugin protocol over stdio and a stray write corrupts it. This process owns
// its stdio outright.
setLogger({
  debug: (m) => console.debug(`core: ${m}`),
  info: (m) => console.info(`core: ${m}`),
  warn: (m) => console.warn(`core: ${m}`),
  error: (m) => console.error(`core: ${m}`),
});

process.on("unhandledRejection", (reason) => log.error(`unhandled rejection: ${String(reason)}`));
process.on("uncaughtException", (err) => log.error(`uncaught exception: ${String(err)}`));

/**
 * Conservative on purpose, and the service clamps anything under 5 minutes
 * anyway. Two siesta apps poll independently against one shared rate limit, so
 * a tight cadence here costs roughly double; core's idle gate already skips
 * ticks when Claude Code itself has been quiet for 20 minutes. 15 minutes
 * matches the Stream Deck plugin's default. This is what keeps the *title*
 * current — the menu opening fires its own refresh on top.
 */
const AUTO_REFRESH_MS = 15 * 60_000;

/**
 * There is one status item, so one consumer id is the whole refcount. It asks
 * for every account, since the menu shows them side by side; the registry keeps
 * up with accounts coming and going, so nothing here has to re-arm.
 */
const AUTO_REFRESH_CONSUMER = "menubar";

/** Passed by scripts/launch.sh, which is what the Desktop launcher runs. */
const OPEN_MENU_FLAG = "--open-menu";

// Module scope: a Tray that goes out of scope can be garbage collected and take
// the status item with it.
let tray: Tray | undefined;
// Held for the same reason, until the next one replaces it.
let visibleMenu: Menu | undefined;
let opening = false;
let lastTitle = "";

const SUBTITLES = supportsSubtitles(process.getSystemVersion());

function currentGroups(): GroupInput[] {
  return accountsService.groups().map((g) => ({ ...g, accounts: accountsService.list(g.id) }));
}

function currentModel(): MenuModel {
  return buildMenuModel({
    groups: currentGroups(),
    snapshotFor: (slug) => quotaRegistry.snapshotFor(slug),
    now: new Date(),
    subtitles: SUBTITLES,
  });
}

function renderTray(): void {
  const { trayTitle } = currentModel();
  // The same no-op suppression the services use on their own snapshots: this runs
  // for every account's numbers, and the title only shows one of them.
  if (trayTitle === lastTitle) return;
  lastTitle = trayTitle;
  // monospacedDigit stops the status item from shifting width as digits change.
  // There is no colour option: setTitle's options carry only fontType, and a
  // template icon is forced monochrome by macOS, so depletion is not signalled
  // in the menu bar — you get the number, and the colour story lives elsewhere.
  tray?.setTitle(trayTitle, { fontType: "monospacedDigit" });
}

function toTemplate(rows: readonly MenuRow[]): MenuItemConstructorOptions[] {
  return rows.map((row): MenuItemConstructorOptions => {
    switch (row.kind) {
      case "separator":
        return { type: "separator" };
      case "header":
        return { type: "header", label: row.label };
      case "info":
        // Disabled is macOS's only vocabulary for "a readout, not a button".
        return { label: row.label, enabled: false };
      case "submenu":
        return { label: row.label, submenu: toTemplate(row.rows) };
      case "account":
        return {
          type: "checkbox",
          label: row.label,
          sublabel: row.detail,
          checked: row.checked,
          click: () => onClick(row.id),
        };
      case "action":
        return {
          type: row.checked == null ? "normal" : "checkbox",
          label: row.label,
          checked: row.checked,
          click: () => onClick(row.id),
        };
    }
  });
}

/**
 * Look the row up again rather than closing over the one the menu was built
 * with: the account under the cursor may have turned out to be signed out since,
 * and its label already says that a click signs in.
 */
function onClick(id: string): void {
  const row = namedRows(currentModel().rows).find((r) => r.id === id);
  if (!row || !("action" in row) || !row.action) return;
  const action = row.action;
  perform(action).catch((err) => {
    log.error(`${action.type} failed: ${String(err)}`);
    void say({ message: "That didn't work", detail: err instanceof Error ? err.message : String(err) }, "error");
  });
}

async function perform(action: MenuAction): Promise<void> {
  switch (action.type) {
    case "swap":
      // No banner. The Stream Deck plugin already raises one on "swapped", and
      // core keeps that decision host-side precisely so one swap does not
      // produce two notifications with both apps running. The user clicked the
      // row, so they know; the tick has moved the next time it opens.
      return accountsService.swap(action.slug);
    case "login":
      // There is no callback from the flow, so the service polls the keychain
      // every 2s for up to 3 minutes and adopts whatever lands.
      openTerminalWithCommand(accountsService.loginCommand(action.groupId, action.slug));
      accountsService.pollForNewLogin(undefined, { groupId: action.groupId });
      return;
    case "openSession":
      openTerminalWithCommand(accountsService.sessionCommand(action.groupId));
      return;
    case "createGroup": {
      const name = await askForText("New account group", "A name for the group, such as Work:");
      if (name == null) return;
      const { options, ...question } = askSharing(name);
      const choice = await pick(question, options);
      if (choice == null) return;
      const share = choice === 0;
      const { group, command } = await accountsService.createGroup(name, { share });
      return say(groupCreated(group.name, command, share));
    }
    case "moveAccount": {
      const question = confirmMove(currentGroups(), action.slug, action.groupId);
      if (!question || !(await ask(question))) return;
      const { visible } = await accountsService.moveAccount(action.slug, action.groupId);
      const group = accountsService.groups().find((g) => g.id === action.groupId);
      if (visible === false && group) return say(loginNotSeen(group.name), "warning");
      return;
    }
    case "removeGroup": {
      const question = confirmRemove(currentGroups(), action.groupId);
      if (!question || !(await ask(question))) return;
      return accountsService.removeGroup(action.groupId);
    }
    case "quit":
      app.quit();
  }
}

/** With no window of its own, the app has to come forward or an alert opens behind everything. */
async function say(text: Message, type: "info" | "warning" | "error" = "info"): Promise<void> {
  app.focus({ steal: true });
  await dialog.showMessageBox({ type, ...text, buttons: ["OK"] });
}

async function ask({ confirm, ...text }: Question): Promise<boolean> {
  return (await pick(text, [confirm])) === 0;
}

/** Which of `options` was chosen; null for a cancel. */
async function pick(text: Message, options: readonly string[]): Promise<number | null> {
  app.focus({ steal: true });
  const { response } = await dialog.showMessageBox({
    type: "question",
    ...text,
    buttons: [...options, "Cancel"],
    defaultId: 0,
    cancelId: options.length,
  });
  return response === options.length ? null : response;
}

function syncRegistryFromDisk(reason: string): Promise<void> {
  // Another siesta app may have added, removed or swapped accounts while this
  // one was not looking, and nothing pushes that across processes. reload() is
  // pull-only: it re-reads one small JSON document and stays silent unless the
  // fingerprint actually moved. The silence matters — quotaRegistry answers
  // "changed" with a network refresh, so an unconditional emit would spend an
  // API call every time the menu opened.
  return accountsService.reload().then(
    (changed) => {
      if (changed) log.info(`accounts: registry changed while ${reason}`);
    },
    (err) => log.warn(`accounts: reload failed (${reason}): ${String(err)}`),
  );
}

/** Numbers older than this are worth a short wait before showing them. */
const FRESH_ENOUGH_MS = 60_000;

/** And this is as long as a click is made to wait. A normal answer takes a fraction of it. */
const MAX_WAIT_MS = 1_500;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Show the menu, with numbers from now rather than from the last poll.
 *
 * The fetch comes first because a menu can't be corrected once it is up.
 * Electron documents a menu item's label as settable at any time, but on macOS
 * (44.4.1, macOS 27) the open NSMenu keeps what it was built with — label,
 * sublabel and tick alike. This app used to open at once and write the answer in
 * when it landed; it never showed, and every menu was one open out of date.
 *
 * So: at once when everything is fresh, otherwise when the answers arrive or
 * time runs out, with whatever is known by then.
 */
async function openMenu(): Promise<void> {
  if (opening) return; // a second click while the first is still fetching
  opening = true;
  try {
    await syncRegistryFromDisk("the menu was closed");
    const wait = quotaRegistry.hasStale(FRESH_ENOUGH_MS);
    // This is also why the app has no Refresh row: opening it *is* the refresh.
    const refreshed = quotaRegistry.refreshAll();
    if (wait) await Promise.race([refreshed, sleep(MAX_WAIT_MS)]);
    visibleMenu = Menu.buildFromTemplate(toTemplate(currentModel().rows));
    tray?.popUpContextMenu(visibleMenu);
  } finally {
    opening = false;
  }
}

function trayImage(): NativeImage {
  // getAppPath() is the workspace directory under `electron .` and the resource
  // root inside a bundled .app; __dirname would only ever be right for one.
  const image = nativeImage.createFromPath(path.join(app.getAppPath(), "imgs", "trayTemplate.png"));
  // macOS recolours template images to match the menu bar and inverts them
  // while the menu is open. Without this the glyph stays black on a dark bar.
  image.setTemplateImage(true);
  return image;
}

// Without this the name is taken from package.json and comes out as
// "@siesta/desktop" — in the userData path, and anywhere macOS shows the app to
// the user.
app.setName("siesta");

// No Dock icon and no window — this is a menu bar app. (A packaged build would
// also want LSUIElement in its Info.plist; packaging is not in scope yet.)
app.dock?.hide();

// Never fires, because this app creates no windows. It is here because the
// default handler for it quits the app, and a menu bar app must outlive having
// no windows if one is ever added.
app.on("window-all-closed", () => {});

async function start(): Promise<void> {
  tray = new Tray(trayImage());
  tray.setToolTip("siesta — Claude Code quota");
  tray.setTitle(lastTitle, { fontType: "monospacedDigit" });

  // Deliberately no setContextMenu(): with a context menu set, macOS opens it
  // at the NSStatusItem level and we lose the only hook that runs *before* the
  // menu appears — which is where the cross-process registry re-read has to go.
  tray.on("click", () => void openMenu());
  tray.on("right-click", () => void openMenu());

  powerMonitor.on("resume", () => {
    // Clears the 5s coalesce window, and — because timers do not advance while
    // the machine sleeps — schedules one catch-up fetch a few seconds later if
    // the snapshot is already older than the poll interval. Without it the
    // title would show last night's percentage until 15 minutes of awake time
    // had passed. The delay is core's, so the Wi-Fi has a chance to come back.
    quotaRegistry.markAwake();
    void syncRegistryFromDisk("asleep");
  });

  // Order is load-bearing. quotaRegistry.start() reads accountsService.list(),
  // so the accounts service must have resolved first.
  await accountsService.start();
  quotaRegistry.start();

  // Subscribe only now: quotaRegistry.start() registers its own "changed"
  // listener that re-syncs per-account state and re-points the poll timer, and
  // EventEmitter runs listeners in registration order. Going first would repaint
  // the title from a registry that has not yet heard about the new account.
  accountsService.on("changed", renderTray);
  quotaRegistry.on("snapshot", (snap: QuotaSnapshot) => {
    // "snapshot" is emitted twice for the active account — once tagged with its
    // slug, once aliased to null. Every account has a row here, so the tagged one
    // is the one to keep: it says whose numbers they are.
    if (snap.slug == null) return;
    if (snap.error) log.warn(`quota[${snap.slug}]: ${snap.error}`);
    else log.info(`quota[${snap.slug}]: 5h=${formatPercent(snap.fiveHour?.utilization)} 7d=${formatPercent(snap.sevenDay?.utilization)}`);
    renderTray();
  });

  // One request for the whole app. It fetches straight away, having nothing to
  // show yet, so there is no refresh to fire here.
  quotaRegistry.requestAutoRefresh(AUTO_REFRESH_CONSUMER, AUTO_REFRESH_MS, "all");
  renderTray();
  log.info(`ready — ${accountsService.list().length} account(s), active ${accountsService.activeSlug ?? "none"}`);
  // The Desktop launcher passes this. Whoever just double-clicked an icon is
  // looking at the middle of the screen, not at a new glyph in the menu bar.
  if (process.argv.includes(OPEN_MENU_FLAG)) void openMenu();
}

// A menu bar app has to be a singleton. A second copy is not a second window
// the user can close — it is a second status item showing the same number with
// no way to tell them apart, a second auto-refresh timer against the same rate
// limit, and a second writer to the account registry. `npm run desktop` twice
// is enough to get there.
//
// The lock is keyed on the app name, so this must come after setName(). macOS
// releases it when the holder exits, including on a crash.
if (app.requestSingleInstanceLock()) {
  // Starting it again when it is already running is someone who can't find it.
  // Electron emits this in the first instance, always after "ready"; the tray
  // can still be a moment away, and start() opens the menu itself in that case.
  app.on("second-instance", () => {
    if (tray) void openMenu();
  });
  void app.whenReady().then(start);
} else {
  log.warn("another instance is already running — exiting");
  app.quit();
}
