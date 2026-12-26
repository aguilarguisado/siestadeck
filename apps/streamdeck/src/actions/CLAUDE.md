# apps/streamdeck/src/actions/ — Stream Deck action classes

Each file here is one Stream Deck action: a class extending `SingletonAction<TSettings>` decorated with `@action({ UUID: "io.github.aguilarguisado.siestadeck.<name>" })`. The UUID must match an entry in `io.github.aguilarguisado.siestadeck.sdPlugin/manifest.json`. Registration happens in `apps/streamdeck/src/plugin.ts:34-39` — add new actions to that list.

## The pattern (copy this shape)

```ts
@action({ UUID: "io.github.aguilarguisado.siestadeck.my-action" })
export class MyAction extends SingletonAction<MySettings> {
  private visible = new Map<string, Visible>();   // one entry per on-screen key

  constructor() {
    super();
    someService.on("snapshot", (snap) => {
      for (const v of this.visible.values()) void this.draw(v, snap);
    });
  }

  override async onWillAppear(ev) { /* register in this.visible, render cached snapshot */ }
  override onWillDisappear(ev)    { /* delete from this.visible, clear any per-key timers */ }
  override async onDidReceiveSettings(ev) { /* update settings, re-render */ }
  override onKeyDown(ev)          { /* trigger an explicit refresh / swap / etc. */ }
}
```

Reference implementation: `quotaMeter.ts`, or `allAccounts.ts` for one without per-key timers.

## The hard rules

1. **Never fetch, poll, or read files inside an action.** Subscribe to a service snapshot. See the constructor of `quotaMeter.ts`; never inline equivalents elsewhere.
2. **Track `this.visible` by `action.id`**, not by some other key. `onWillAppear` may fire multiple times for multi-button setups (one event per physical key); each gets its own id.
3. **Lazy services require `.acquire(action.id)` in `onWillAppear` and `.release(action.id)` in `onWillDisappear`.** Applies to `activeSessionService` (see `apps/streamdeck/src/actions/activeModel.ts` for the consumer side). The `quotaRegistry` and `accountsService` are eager — no acquire needed.
4. **Clear per-key timers in `onWillDisappear`.** See `scheduleTick` in `quotaMeter.ts` (cleared in its `onWillDisappear`) — a 1-second tick re-renders the "WAIT Xs" countdown badge during 429 backoff. Leaking these keeps the event loop alive after a key disappears.
5. **Don't call `setTitle()` with anything but `""`.** siestadeck renders text inside the SVG so it can use Helvetica + theme colors; Stream Deck's overlay title is always cleared, also in `onTitleParametersDidChange`.
6. **Render via `renderXxx(...)` (in `apps/streamdeck/src/render/svg.ts`) → `toImageUri(svg)` → `action.setImage(uri)`.** Don't construct SVG strings inline in actions.

## Settings

Settings are TypeScript types persisted by Stream Deck per-key. They arrive on `onWillAppear`, `onDidReceiveSettings`, and `onKeyDown` events. The Property Inspector HTML in `io.github.aguilarguisado.siestadeck.sdPlugin/pi/<action>.html` defines the form fields; field `name` attributes map to settings keys. PI form values come back as **strings** even for numeric inputs — coerce with `Number()` (see `applyAutoRefresh` in `quotaMeter.ts`).

## PI dropdowns (account and group pickers)

If your action needs an account or group dropdown, override `onSendToPlugin` and call `handleAccountDatasource(ev)` from `apps/streamdeck/src/piDatasources.ts`. Its `DATASOURCES` map is the list of names a PI can ask for. The `value`s are a stored format, saved per key by Stream Deck, and `""` always means the default, so an existing key with no setting keeps doing what it did.

## Whose quota a key shows

"The active account" is ambiguous once there are groups, since each has one. A key's `account` setting is resolved in `accountChoice.ts` and nowhere else: `slugFor` says which account it means right now, `targetFor` what to ask the registry to keep current.

- **`"snapshot"` arrives twice for main's active account**, tagged with its slug and again with `slug: null`. A key that can show any account filters on the tag and skips the `null` copy.
- **Subscribe to `accountsService` `"changed"` too.** A swap or a move changes *whose* numbers a key shows without any new numbers arriving.
- **A pinned key carries its account's name and colour, and a white outline while that account is in use** (`AccountTag.active`). White outline means "in use" on every tile, so keep it for that; an "active account" key looks as it always did.
- **All Accounts picks its rows in `pickAccounts`** (`draw/allAccounts.ts`), which decides what is drawn and what is polled. By default an account in use always gets a row; the numbered pages stay fixed instead, because on two keys side by side an account moved onto the first would push another off both.

## Auto-refresh: on by default, refcounted per key

A key that shows quota asks the registry to keep it current for as long as it is on screen:

```ts
override async onWillAppear(ev) { quotaRegistry.requestAutoRefresh(ev.action.id, ms, target); }
override onWillDisappear(ev)    { quotaRegistry.releaseAutoRefresh(ev.action.id); }
```

Same acquire/release shape as `activeSessionService`, and the same rule: **release on disappear**, or an off-screen key keeps spending requests. The last release stops the polling. `target` is whose quota the key shows (`AutoTarget`; the active account by default), and asking again under the same id replaces the request, which is how a settings change takes effect.

- **`autoRefresh` is on unless the user unticked it.** `undefined` is a key that has never been opened in the Property Inspector, so `quotaMeter.ts` tests for `=== false`, not `!== true`. A gauge that is only correct in the second after you press it is not a gauge. The PI checkbox carries `default="true"` so it shows what the code does.
- **Opting out is a *release*, not a zero cadence.** Two quota keys where one had auto-refresh off used to mean neither polled — `enableAutoRefresh(null, 0)` from the second key switched off the first. The registry now runs the tightest cadence any *live* consumer asked for.
- **Cadence is clamped to ≥5 minutes** in the service, whatever the PI says, and automatic ticks are skipped entirely while Claude Code has been idle for 20+ minutes.
- **A key appearing with nothing cached fetches immediately.** The registry does this (`primeNow`), not the action — don't add a `refresh()` to `onWillAppear`, it would spend a request every time the key comes back into view — a page or profile switch — with the cadence and the idle gate ignored. This is why a reloaded plugin shows real numbers rather than `--%` for fifteen minutes.
- **A device disconnect pauses; it never releases.** `plugin.ts` calls `quotaRegistry.suspendAuto()` / `activeSessionService.suspend()` on the last disconnect and the matching `resumeAuto()` / `resume()` on connect. Stream Deck sends neither `onWillDisappear` when the deck goes away nor `onWillAppear` when it comes back — the SDK's own action store still lists those keys — so a release there is never undone: the quota keys stop polling for good and the Active Model key freezes. The registry's resume catches up a stale snapshot on its own, so don't add a re-request or a `refresh()` to the connect handler either.
- **One timer per account serves every key showing it.** `ExtraUsage` requests the same 15-minute default with no PI of its own, so an extra-usage-only deck still updates; a deck with both keys polls once for the pair.
- **A key press is still a manual refresh**, throttled by core's 5s floor. Don't add per-action throttling on top — it is already there, per account.
