# apps/desktop/ — @siesta/desktop: the macOS menu bar app

The Stream Deck plugin's readout for people without a Stream Deck: live 5h utilisation beside
the clock, and a menu with the 7d and Fable windows, a one-click account swap, and login.
**macOS only** — core and the plugin stay cross-platform, this app does not, so there are no
`isMac`/`isWindows` branches in here.

**Only one copy runs at a time** (`app.requestSingleInstanceLock()`, which must come after
`app.setName()` because the lock is keyed on the name). A second copy is not a second window
the user can close — it is a second status item showing the same number with no way to tell
them apart, a second auto-refresh timer against the same rate limit, and a second writer to
the account registry. The copy that finds the lock taken makes the running one open its menu
(`second-instance`): starting Siesta twice is what someone does who can't find it.

## Menu rows say what they do

Where you are and where a click would take you are two separate rows: a greyed
`Account: <name>` status line, then an enabled `Switch to <next name>`. They were one row at
first, and it did not read as a button — a noun phrase directly under three other noun
phrases that genuinely are labels. If you add a row here, check it survives that test.

**There is no Refresh row, and re-adding one would be a regression.** Opening the menu fires
`quotaRegistry.refresh()`, the result is written into the menu while it is open, and a timer
keeps it current between opens. A Refresh button could therefore only ever repeat what the
click that opened the menu already did — and the 5s floor in core would swallow it anyway,
so it would read as broken.

## Updating a menu that is already on screen

The refresh fired by opening the menu lands a few hundred milliseconds *after* macOS has put
the menu on screen, so `refreshOpenMenu()` in `main.ts` writes the new labels into the live
`NSMenu` — `MenuItem.label` and `.enabled` are documented as settable after
`buildFromTemplate`, and macOS re-lays out an open menu when a title changes.

That is the only reason `menuModel.ts` rows carry an `id` and export `rowKey()`: the Electron
item `id` is how a row is found again a moment later. **Identity is a name, not a position** —
a refresh that comes back 401 replaces three window rows with one `Signed out` prompt, so
positions would address the wrong row. A row whose name is not in the open menu is skipped,
and that open menu keeps the numbers it was built with; the next one is built correctly.
Adding a row means giving it an `InfoRowId`, and the `row identity` tests in
`menuModel.test.ts` will fail if two rows can ever share one.

## The single most important architectural fact

**The menu is a native `NSMenu`, built by `Menu.buildFromTemplate`.** There is no renderer
process: no `BrowserWindow`, no HTML, no preload script, no IPC, no `contextBridge`. The
whole app is the main process, and `@siesta/core` runs directly in it exactly as it does in
the plugin's host. `app.dock.hide()` keeps it menu-bar-only.

If you find yourself creating a `BrowserWindow`, you have taken a wrong turn.

## The pure/glue split — this is what keeps the coverage gate green

| File | What it is | Coverage |
|---|---|---|
| `src/menuModel.ts` | Every decision about which rows exist, what they say, whether they are clickable. Pure function over plain data. | 100%, in the gate |
| `src/format.ts` | Percentages and friendly durations. Pure. | 100%, in the gate |
| `src/main.ts` | Electron glue: Tray, Menu, powerMonitor, service wiring. | **excluded** in `vitest.config.ts` |

`menuModel.ts` is to `main.ts` what `../streamdeck/src/actions/draw/*.ts` is to the action
classes. `main.ts` is the **only** file that may be excluded from coverage — the threshold is
a single aggregate 80% across all three workspaces, so glue that grows logic drags the whole
repo down. If a second desktop file starts wanting an exclusion, the logic has leaked into
the glue: move it into `menuModel.ts` instead of listing it.

Nothing outside `main.ts` may import `electron`.

## Rules carried over from the plugin

1. **The view never fetches, polls, or reads a file.** It subscribes to service snapshots and
   rebuilds a menu. All network, file and keychain I/O lives in `@siesta/core`.
2. **`setLogger()` before anything in core runs.** The default sink is a no-op, so anything
   logged earlier is dropped. Unlike the Stream Deck host, `console` *is* safe here — that
   host speaks the plugin protocol over stdio; this process owns its stdio outright.
3. **Start order is load-bearing**: `await accountsService.start()` → `quotaRegistry.start()`.
   The registry reads `accountsService.list()` in `start()`.
4. **Subscribe to `accountsService` *after* `quotaRegistry.start()`.** The registry registers
   its own `"changed"` listener there to re-sync per-account state and re-point the poll
   timer, and `EventEmitter` runs listeners in registration order — going first repaints the
   title from a registry that has not yet heard about the new account.
5. **`"snapshot"` fires twice for the active account** (`quota.ts:623-631`) — once tagged with
   its slug, once aliased to `null`. Keep the alias, drop the rest, or every refresh repaints
   twice.
6. **Do not start `activeSessionService`.** It tails JSONL files and this app shows no active
   model.
7. **Do not import from `apps/streamdeck`** — that app is not a library. `formatResetTime()`
   lives in its `render/svg.ts` and is tuned for a 144px tile; `src/format.ts` here is the
   menu's own, deliberately wordier, formatter.

## The cross-process seam

Both apps run at once and share `~/.config/siestadeck/accounts.json`, the credential stashes
and the Anthropic rate limit. Read the "Sharing a machine with a second app" section of
`../../packages/core/CLAUDE.md` before touching any of this.

- **`accountsService.reload()` runs when the menu is about to open, and on system wake.**
  `reload()` is pull-only — nothing watches `accounts.json` — so the host has to call it at
  the moments it already treats as "we may have missed something". That is what makes a swap
  on the Stream Deck show up here.
- **This is why the tray has no `setContextMenu()`.** With a context menu set, macOS opens it
  at the `NSStatusItem` level and the `click` event is no longer a hook that runs *before* the
  menu appears. Leaving it unset and calling `tray.popUpContextMenu()` from `click` is what
  buys the pre-open re-read.
- **Never mutate the registry directly** — go through the service, which re-reads before every
  write.
- **No notification on `"swapped"`.** The plugin already raises one, and core keeps that
  decision host-side precisely so one swap does not produce two banners.
- **Auto-refresh is 15 minutes**, matching the plugin's default. The service clamps anything
  under 5. Two apps polling independently means roughly twice the request rate against one
  shared limit; the menu refreshing on open is what keeps the numbers you read current, and
  the timer is what keeps the *title* honest between opens.
- **One `requestAutoRefresh("menubar", …)` at startup, and that is the whole wiring.** The
  registry re-points it at whichever account is active, so nothing here re-arms on a swap.
  The `armAutoRefresh()` this app used to carry existed only because the old API bound to a
  slug; it is gone, and re-introducing per-host slug tracking would be a step backwards.
- **Wake is handled in core.** `markAwake()` clears the coalesce window *and* schedules one
  catch-up when the snapshot has outlived the poll interval — timers do not run while the
  machine sleeps, so an overnight sleep would otherwise leave last night's number in the menu
  bar until 15 minutes of awake time had passed.

## Build

```bash
npm run desktop         # from the repo root: build + launch
npm run build:desktop   # bundle only
npm run desktop:launcher   # put Siesta.app on the Desktop
```

- **`Siesta.app` is a launcher, not a package.** `scripts/install-launcher.mjs` writes an
  AppleScript applet that runs `scripts/launch.sh` from this checkout, by absolute path: move
  the checkout and it has to be installed again. It replaces only an app with its own bundle id.
- **`launch.sh` runs with Finder's bare `PATH`**, so it calls Electron by its full path and goes
  through a login shell only when it has to install or build. It builds only when `dist/` is
  *missing*; after editing the source, run `npm run build:desktop` or the launcher starts the
  old bundle. It logs to `~/Library/Logs/siesta.log`.

- **`tsconfig.json` mirrors `../streamdeck/tsconfig.json`'s `rootDir: "../.."` + `paths`
  trick**, and for the same reason: core is consumed as TypeScript *source*, and `rootDir` is
  what widens `@rollup/plugin-typescript`'s file filter to cover `packages/core/src/**`.
  Narrow it and Rollup reads raw `.ts` and dies with a parse error naming a core file;
  delete it and TS 6 raises TS5011.
- **Rollup outputs CommonJS** to `dist/main.cjs`. Electron supports an ESM main process, but
  it loads the entry asynchronously, which races listener registration against early startup
  events. `electron` is `external` — the runtime injects it; bundling it pulls in the npm
  package's install shim instead of the API.
- **No `terser`**, unlike the plugin: there is no distributable to shrink yet, and an app with
  no devtools debugs entirely through terminal stack traces.
- **The tray icon is a template image.** `assets/tray.svg` → `imgs/trayTemplate.png` (+`@2x`)
  via `scripts/build-tray-icon.mjs`, which runs on `prebuild`. macOS recolours template images
  to match the menu bar and inverts them while the menu is open, which is also why the tray
  *title* carries no colour — `setTitle`'s options only hold `fontType`.
- **CI builds this on macOS only** (`if: matrix.os == 'macos-latest'`). `typecheck` runs on
  both legs and should stay that way. Packaging a signed/notarised `.app` is not in scope yet.
