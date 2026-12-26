import { EventEmitter } from "node:events";

import { readClaudeCredentials } from "./keychain.js";
import { accountsService } from "./accounts.js";
import { isClaudeIdle } from "./idle.js";
import { log } from "./log.js";
import {
  backoffLabel,
  buildSnapshot,
  computeBackoffMs,
  decideRefresh,
  IDLE_THRESHOLD_MS,
  isSnapshotStale,
  resolveAutoInterval,
  shouldClearAuthBackoff,
  UNAUTHORIZED_BACKOFF_MS,
  CATCHUP_DELAY_MS,
  type BackoffReason,
  type QuotaSnapshot,
  type QuotaWindowSnapshot,
  type UsageResponse,
} from "./quotaPolicy.js";

export type { QuotaSnapshot, QuotaWindowSnapshot } from "./quotaPolicy.js";

const ENDPOINT = "https://api.anthropic.com/api/oauth/usage";

/** A request that never comes back would leave its account "in flight" for good. */
const USAGE_TIMEOUT_MS = 20_000;

/**
 * Space between background fetches for different accounts, so polling several of
 * them does not mean asking for all of them in the same instant.
 */
const STAGGER_MS = 2_000;

/** How fresh an account nobody is using has to be for `refreshAll` to leave it be. */
const BACKGROUND_FRESH_MS = 60_000;

/**
 * Which accounts a view wants kept current.
 *
 * `"active"` is whoever plain `claude` is signed in to, and `activeIn` the same
 * for another group. Both are resolved again on every account change, so the
 * request follows a swap. `slug` and `slugs` name accounts outright, whether or
 * not they are in use.
 */
export type AutoTarget =
  | "active"
  | "all"
  | { slug: string }
  | { activeIn: string }
  | { slugs: readonly string[] };

type TokenSource = () => Promise<string>;

async function fetchUsage(token: string): Promise<UsageResponse | { status: number; retryAfter?: number }> {
  const res = await fetch(ENDPOINT, {
    headers: { Authorization: `Bearer ${token}`, "anthropic-beta": "oauth-2025-04-20" },
    signal: AbortSignal.timeout(USAGE_TIMEOUT_MS),
  });
  if (res.status === 429) {
    return { status: 429, retryAfter: Number(res.headers.get("retry-after")) * 1000 };
  }
  if (!res.ok) return { status: res.status };
  return (await res.json()) as UsageResponse;
}

type AccountState = {
  slug: string;
  tokenSource: TokenSource;
  latest?: QuotaSnapshot;
  inFlight: boolean;
  lastAttemptAt: number;
  backoffUntil: number;
  backoffReason?: BackoffReason;
  /**
   * The access token an "auth" backoff was recorded against, so a later refresh
   * can tell "the login is still lost" from "a new credential has landed since".
   * Unset for every other backoff reason and cleared on every success.
   */
  authFailedToken?: string;
  autoTimer?: NodeJS.Timeout;
  /** The one-shot catch-up scheduleCatchUp() arms, for a wake and a resume alike. */
  catchUpTimer?: NodeJS.Timeout;
  /**
   * Configured auto-refresh cadence in ms (already clamped to MIN_AUTO_POLL_MS).
   * Resolved from the views' `requestAutoRefresh` cadences and remembered
   * across suspend/resume, so a pause does not forget what was asked for.
   * 0 means "auto-refresh disabled".
   */
  autoIntervalMs: number;
};

/**
 * Per-account quota fetcher.
 *
 * Policy:
 *  - **Nothing polls until a view asks.** `requestAutoRefresh(id, ms)` is how a
 *    view says "keep this current while I'm on screen" — the active account by
 *    default, or any other `AutoTarget`; `releaseAutoRefresh(id)` withdraws it, and the last withdrawal stops the
 *    polling. Hosts default it on — a readout that is only right just after you
 *    press it isn't a readout — but the service itself starts silent.
 *  - **Per-account 5s floor.** Two refresh calls within 5s for the same
 *    account are coalesced; the second returns the cached snapshot. This is the
 *    throttle on a user hammering a key, and on a host that refreshes on every
 *    menu open.
 *  - **429 backoff.** A 429 response sets a per-account `backoffUntil`
 *    timestamp (1 → 10 minutes); refresh attempts within that window return
 *    the cached snapshot without hitting the network.
 *  - **401/403 backoff.** An auth failure sets a 30-minute `backoffUntil`
 *    so we don't keep hammering Anthropic with a stale token and earn an
 *    actual 429.
 *  - **Idle gating.** An auto tick spends no request when Claude Code itself
 *    has been quiet for 20 minutes. Manual `refresh()` calls are unaffected.
 *  - **5-minute cadence floor**, whatever any host asks for.
 */
export class QuotaRegistry extends EventEmitter {
  private accounts = new Map<string, AccountState>();

  /**
   * What each live view asked for — see `requestAutoRefresh`. An account polls at
   * the tightest cadence of the requests that cover it, and one that no request
   * covers does not poll.
   */
  private autoRequests = new Map<string, { intervalMs: number; target: AutoTarget }>();

  /**
   * Set by `suspendAuto()`. Checked by every arming path, so a request or an
   * account change arriving while no UI is watching cannot quietly restart the
   * polling that suspend just stopped.
   */
  private suspended = false;

  /**
   * Park `state` until `until`, recording why.
   *
   * `token` is only meaningful for `"auth"`: it is the credential the verdict
   * was passed on, so a later refresh can tell "the login is still lost" from
   * "a new credential has landed since". A `"rate"` backoff clears it, because
   * a 429 says nothing about the credential and leaving a stale token behind
   * would let `shouldClearAuthBackoff` read it later as evidence.
   *
   * Does not publish. Callers publish after, so the snapshot they build sees
   * the reason this just set.
   */
  private setBackoff(
    state: AccountState,
    until: number,
    reason: BackoffReason,
    token?: string,
  ): void {
    state.backoffUntil = until;
    state.backoffReason = reason;
    state.authFailedToken = reason === "auth" ? token : undefined;
  }

  /**
   * Drop any backoff on `state`.
   *
   * `resetAttempt` additionally zeroes `lastAttemptAt`, which defeats the 5s
   * coalesce floor so a refresh issued right afterwards actually reaches the
   * network. Exactly one caller wants that — the re-login path, where the whole
   * point is to get the gauge back within a couple of seconds — so it is a
   * named argument rather than a default. Turning it on everywhere would
   * quietly delete the coalescing that stops a double-press becoming two
   * requests.
   */
  private clearBackoff(state: AccountState, opts: { resetAttempt?: boolean } = {}): void {
    state.backoffUntil = 0;
    state.backoffReason = undefined;
    state.authFailedToken = undefined;
    if (opts.resetAttempt) state.lastAttemptAt = 0;
  }

  start(): void {
    this.sync();
    accountsService.on("changed", () => {
      // A re-login (Login action, or a press on a logged-out quota tile) adopts
      // fresh creds and emits "changed" without altering the slug set, so
      // sync() alone would leave the stale 30-min auth backoff in place and the
      // tile stuck on "LOG IN". Clear *auth* backoffs (never a real 429) and
      // refresh so the gauge returns within a couple of seconds.
      //
      // Only for the account in use. Every swap emits "changed", so doing this
      // for the rest would send a signed-out account back to Anthropic each
      // time; refresh() on its own re-reads their credential and lets go of the
      // backoff only if it is a different one.
      const lapsed = [...this.accounts.values()].filter((s) => s.backoffReason === "auth");
      const active = lapsed.find((s) => s.slug === accountsService.activeSlug);
      // resetAttempt: without it the refresh below lands inside the 5s coalesce
      // window and the tile stays on LOG IN after a good re-login.
      if (active) this.clearBackoff(active, { resetAttempt: true });
      this.sync();
      for (const s of lapsed) void this.refresh(s.slug);
    });
    accountsService.on("swapped", (slug: string) => {
      // Move the polling to the account that is now active before anything
      // else: "swapped" does not go through sync(), so this is the only hook
      // that stops us polling the account the user just left.
      this.applyAutoRequests();
      const state = this.accounts.get(slug);
      if (!state) return;
      if (state.latest) this.publish(state, state.latest);
      state.lastAttemptAt = 0;
      void this.refresh(slug);
    });
  }

  stop(): void {
    for (const s of this.accounts.values()) this.disarmAuto(s);
    this.accounts.clear();
    this.autoRequests.clear();
  }

  /**
   * Returns the most recent snapshot for the given slug (or the active
   * account if slug is null). No network call. If nothing has been
   * fetched yet for that account, returns undefined.
   */
  snapshotFor(slug: string | null): QuotaSnapshot | undefined {
    const resolvedSlug = slug ?? accountsService.activeSlug;
    if (!resolvedSlug) return undefined;
    const snap = this.accounts.get(resolvedSlug)?.latest;
    if (!snap) return undefined;
    // For "active" subscribers, return a copy with slug=null so they can
    // recognise it as the active alias.
    return slug ? snap : { ...snap, slug: null };
  }

  /**
   * Trigger one refresh for the given slug (or the active account if
   * undefined). Coalesces rapid repeat calls and respects 429 backoff.
   * Returns the post-refresh snapshot.
   */
  async refresh(slug?: string): Promise<QuotaSnapshot | undefined> {
    const resolved = slug ?? accountsService.activeSlug;
    if (!resolved) return undefined;
    const state = this.accounts.get(resolved);
    if (!state) return undefined;
    const now = Date.now();
    const decision = decideRefresh({
      now,
      lastAttemptAt: state.lastAttemptAt,
      backoffUntil: state.backoffUntil,
      inFlight: state.inFlight,
    });
    if (decision === "in-flight") return state.latest;
    // Set when a stale auth backoff was dropped below; carried into the fetch so
    // the credential isn't resolved twice.
    let token: string | undefined;
    if (decision === "backoff") {
      token = (await this.tokenIfAuthBackoffIsStale(state)) ?? undefined;
      if (token == null) {
        this.publishError(
          state,
          backoffLabel(state.backoffReason, state.backoffUntil - now),
          state.backoffUntil,
        );
        return state.latest;
      }
    }
    if (decision === "coalesce") return state.latest;
    state.inFlight = true;
    state.lastAttemptAt = now;
    try {
      token ??= await state.tokenSource();
      const result = await fetchUsage(token);
      if ("status" in result) {
        if (result.status === 429) {
          const wait = computeBackoffMs(result.retryAfter);
          this.setBackoff(state, now + wait, "rate");
          this.publishError(state, backoffLabel("rate", wait), state.backoffUntil);
        } else if (result.status === 401 || result.status === 403) {
          // Stale/expired OAuth token. Try refreshing once via the stashed
          // refresh_token; if that works, retry the usage fetch with the
          // fresh access token. If anything fails, cool down for 30 min so
          // repeated auto-polls don't trip Anthropic's WAF.
          const { recovered, lastToken } = await this.tryRefreshAndRetry(state, token);
          if (!recovered) {
            this.setBackoff(state, now + UNAUTHORIZED_BACKOFF_MS, "auth", lastToken);
            this.publishError(
              state,
              `auth expired (${result.status})`,
              state.backoffUntil,
            );
          }
        } else {
          this.publishError(state, `HTTP ${result.status}`);
        }
      } else {
        this.clearBackoff(state);
        const snap = buildSnapshot(state.slug, result);
        state.latest = snap;
        this.publish(state, snap);
      }
    } catch (err) {
      this.publishError(state, err instanceof Error ? err.message : String(err));
    } finally {
      state.inFlight = false;
    }
    return state.latest;
  }

  /**
   * Bring every account up to date, for a host that shows them side by side:
   * the accounts in use always, the others only when what we have is more than a
   * minute old. Nobody is spending an account that isn't signed in anywhere, so
   * its numbers barely move, and a menu opened five times in a row should not
   * cost five requests for each.
   *
   * All at once, unlike the background polling, because someone is waiting to
   * read the answer. Each result is published as it lands; the promise settles
   * when the last one has.
   */
  async refreshAll(): Promise<void> {
    const due = accountsService
      .list()
      .map((a) => a.slug)
      .filter((slug) => accountsService.isActive(slug) || this.isStale(slug, BACKGROUND_FRESH_MS));
    await Promise.all(due.map((slug) => this.refresh(slug)));
  }

  /**
   * Whether any account's numbers are missing, came from a failed request, or
   * are older than `maxAgeMs` — for a host deciding if they are worth showing
   * as they are.
   */
  hasStale(maxAgeMs: number): boolean {
    return accountsService.list().some((a) => this.isStale(a.slug, maxAgeMs));
  }

  private isStale(slug: string, maxAgeMs: number): boolean {
    const latest = this.accounts.get(slug)?.latest;
    if (latest?.error) return true;
    return isSnapshotStale({
      now: Date.now(),
      fetchedAt: latest?.fetchedAt.getTime(),
      intervalMs: maxAgeMs,
    });
  }

  /**
   * The account's current token, but only when an in-force auth backoff no
   * longer describes it — the credential on file has changed since the failure.
   * Clears the backoff as a side effect and hands the token back so the caller
   * can fetch with it; returns null to leave the backoff standing.
   *
   * Resolving the token is a local credential-store read (plus, at most, one
   * memoized `/profile` identity check), never a usage request — so this cannot
   * dig the rate-limit hole deeper. The alternative is telling the user to sign
   * in again when they already have.
   */
  private async tokenIfAuthBackoffIsStale(state: AccountState): Promise<string | null> {
    if (state.backoffReason !== "auth") return null; // a 429 must run its course
    let current: string | null;
    try {
      current = await state.tokenSource();
    } catch {
      return null; // no credential at all — the login really is gone
    }
    const stale = shouldClearAuthBackoff({
      backoffReason: state.backoffReason,
      backoffToken: state.authFailedToken,
      currentToken: current,
    });
    if (!stale) return null;
    this.clearBackoff(state);
    log().info(`quota[${state.slug}]: new credential on file — dropping auth backoff`);
    return current;
  }

  /**
   * Attempt to mint a fresh OAuth token for this account via
   * `accountsService.refreshTokenFor` and retry the usage fetch once. On
   * success, publishes the new snapshot and reports `recovered`. On failure
   * (missing refresh_token, refresh endpoint rejects, retry still errors), the
   * caller is expected to back off.
   *
   * `lastToken` is the token the backoff should be recorded against: the freshly
   * minted one when a mint happened, `failedToken` otherwise. Reporting the
   * pre-mint token would make the account look re-credentialled to
   * `tokenIfAuthBackoffIsStale` on the very next press, which would retry
   * forever instead of backing off.
   *
   * Runs inside the outer `inFlight=true` block, so concurrent refreshes
   * for the same slug are already serialised.
   */
  private async tryRefreshAndRetry(
    state: AccountState,
    failedToken: string,
  ): Promise<{ recovered: boolean; lastToken: string }> {
    if (state.slug === "__bootstrap__") return { recovered: false, lastToken: failedToken };
    const ok = await accountsService.refreshTokenFor(state.slug);
    if (!ok) return { recovered: false, lastToken: failedToken };
    let token: string;
    try {
      token = await state.tokenSource();
    } catch {
      return { recovered: false, lastToken: failedToken };
    }
    try {
      const result = await fetchUsage(token);
      if ("status" in result) return { recovered: false, lastToken: token };
      this.clearBackoff(state);
      const snap = buildSnapshot(state.slug, result);
      state.latest = snap;
      this.publish(state, snap);
      log().info(`quota[${state.slug}]: refreshed OAuth token`);
      return { recovered: true, lastToken: token };
    } catch {
      return { recovered: false, lastToken: token };
    }
  }

  /**
   * Keep `target` polled every `intervalMs` while `consumerId` is on screen.
   * Reference-counted like `activeSessionService.acquire()`: call it from the
   * moment a view appears, `releaseAutoRefresh` when it goes away, and the last
   * release stops the polling. Asking again under the same id replaces the
   * earlier request.
   *
   * Two things this buys over arming a timer per view:
   *
   * 1. **It follows the account.** Targets are resolved again on every
   *    `"changed"` and `"swapped"`, so `"active"` polls whoever is active now. A
   *    host that armed a slug directly kept polling the account the user swapped
   *    away from, and every host had to re-arm by hand to work around it.
   * 2. **One view cannot silence another.** The tightest surviving request wins
   *    (`resolveAutoInterval`), so turning auto-refresh off on one key stops
   *    that key asking — not the polling that a second key still wants.
   *
   * `intervalMs` is clamped to the 5-minute floor; 0 is the same as releasing.
   */
  requestAutoRefresh(consumerId: string, intervalMs: number, target: AutoTarget = "active"): void {
    if (intervalMs > 0) this.autoRequests.set(consumerId, { intervalMs, target });
    else this.autoRequests.delete(consumerId);
    this.applyAutoRequests();
  }

  /** Withdraw `consumerId`'s cadence request. See `requestAutoRefresh`. */
  releaseAutoRefresh(consumerId: string): void {
    if (!this.autoRequests.delete(consumerId)) return;
    this.applyAutoRequests();
  }

  /** The accounts `target` means right now. */
  private slugsFor(target: AutoTarget): string[] {
    const orNone = (slug: string | null): string[] => (slug == null ? [] : [slug]);
    if (target === "active") return orNone(accountsService.activeSlug);
    if (target === "all") return accountsService.list().map((a) => a.slug);
    if ("slug" in target) return [target.slug];
    if ("activeIn" in target) return orNone(accountsService.activeSlugIn(target.activeIn));
    return [...target.slugs];
  }

  /**
   * Give every account the cadence the live requests add up to, and stand down
   * the ones nothing is asking for any more — which is how a swap stops the
   * polling of the account the user just left.
   *
   * Idempotent on purpose — it runs on every account change, and re-arming a
   * timer that is already running at the right cadence would push the next tick
   * out by a full interval each time, so a host that emits `"changed"` often
   * would never poll at all.
   */
  private applyAutoRequests(): void {
    const asked = new Map<string, number[]>();
    for (const { intervalMs, target } of this.autoRequests.values()) {
      for (const slug of this.slugsFor(target)) {
        asked.set(slug, [...(asked.get(slug) ?? []), intervalMs]);
      }
    }
    const armed: AccountState[] = [];
    // A slug with no state here yet is skipped: the account is in the registry
    // but sync() has not reached it, and sync() ends by calling us again.
    for (const state of this.accounts.values()) {
      const interval = resolveAutoInterval(asked.get(state.slug) ?? []);
      if (interval === 0) {
        if (state.autoIntervalMs > 0) this.disarmAuto(state);
        continue;
      }
      if (state.autoIntervalMs === interval && state.autoTimer) continue;
      state.autoIntervalMs = interval;
      this.armAutoTimer(state);
      armed.push(state);
    }
    void this.primeEach(armed);
  }

  /** `primeNow` one account at a time, so a cold start is not a burst of requests. */
  private async primeEach(states: AccountState[]): Promise<void> {
    for (const state of states) await this.primeNow(state);
  }

  /**
   * Fetch straight away for a view that has just appeared, when what we have to
   * show it is older than the cadence it asked for.
   *
   * Arming a timer is not enough on its own. Every process starts with an empty
   * registry, so a Stream Deck restart or a plugin reload would otherwise draw
   * `--%` until the first tick a quarter of an hour later — exactly the
   * staleness auto-refresh exists to remove. (A deck plugged back in is
   * `resumeAuto`'s job: its keys never left the screen, so none appears.)
   *
   * A cold start (no snapshot at all) deliberately skips the idle gate: a view
   * appearing is a person launching an app or plugging in a deck, and one
   * request per account and process is a fair price for having a number to show
   * them. Once something is on screen the gate applies again, so a machine nobody
   * is coding on still goes quiet.
   */
  private async primeNow(state: AccountState): Promise<void> {
    // Re-checked per account rather than once for the batch: by the time its turn
    // comes the account may be gone, or nobody asking for it.
    if (this.suspended || !state.autoIntervalMs) return;
    if (state.latest == null) {
      await this.refresh(state.slug);
      return;
    }
    const stale = isSnapshotStale({
      now: Date.now(),
      fetchedAt: state.latest.fetchedAt.getTime(),
      intervalMs: state.autoIntervalMs,
    });
    if (stale) await this.autoTick(state);
  }

  /** How long `state` should hang back so as not to land on top of the others. */
  private stagger(pending: (other: AccountState) => boolean, state: AccountState): number {
    let ahead = 0;
    for (const other of this.accounts.values()) if (other !== state && pending(other)) ahead++;
    return ahead * STAGGER_MS;
  }

  private armAutoTimer(state: AccountState): void {
    if (state.autoTimer) clearTimeout(state.autoTimer);
    state.autoTimer = undefined;
    if (!state.autoIntervalMs || this.suspended) return;
    const interval = state.autoIntervalMs;
    const tick = async () => {
      await this.autoTick(state);
      state.autoTimer = setTimeout(() => void tick(), interval);
      state.autoTimer.unref();
    };
    // Only the first tick is offset; every later one keeps the distance.
    const offset = this.stagger((other) => other.autoTimer != null, state);
    state.autoTimer = setTimeout(() => void tick(), interval + offset);
    state.autoTimer.unref();
  }

  /**
   * One automatic fetch, gated on Claude Code actually being in use. Shared by
   * the periodic timer and the wake catch-up so that "we don't poll for a
   * machine nobody is coding on" holds for both.
   */
  private async autoTick(state: AccountState): Promise<void> {
    if (await isClaudeIdle(IDLE_THRESHOLD_MS)) {
      log().debug(`quota[${state.slug}]: idle, skipping auto tick`);
      return;
    }
    void this.refresh(state.slug);
  }

  /** Stop every timer on `state` and forget its cadence. */
  private disarmAuto(state: AccountState): void {
    if (state.autoTimer) clearTimeout(state.autoTimer);
    state.autoTimer = undefined;
    if (state.catchUpTimer) clearTimeout(state.catchUpTimer);
    state.catchUpTimer = undefined;
    state.autoIntervalMs = 0;
  }

  /**
   * Pause all running auto-refresh timers but remember their configured
   * intervals. Call when no UI is observing any more — e.g. the last Stream
   * Deck device disconnects, or a tray window closes.
   */
  suspendAuto(): void {
    this.suspended = true;
    for (const state of this.accounts.values()) {
      if (state.autoTimer) {
        clearTimeout(state.autoTimer);
        state.autoTimer = undefined;
      }
      if (state.catchUpTimer) {
        clearTimeout(state.catchUpTimer);
        state.catchUpTimer = undefined;
      }
    }
  }

  /**
   * Re-arm auto-refresh timers using each account's remembered interval, and
   * catch up any snapshot that has outlived its cadence while we were paused.
   * Call when a UI starts observing again — e.g. a Stream Deck device
   * reconnects.
   *
   * The catch-up is what lets a host pause instead of withdrawing its views'
   * requests. Views still on screen may never ask again when the host comes
   * back (see the disconnect handler in plugin.ts), so the requests have to
   * survive the pause; this makes surviving it cost no staleness.
   */
  resumeAuto(): void {
    this.suspended = false;
    const now = Date.now();
    for (const state of this.accounts.values()) {
      this.armAutoTimer(state);
      this.scheduleCatchUp(state, now);
    }
  }

  /**
   * Tell the registry the machine just woke. Clears the per-account 5s coalesce
   * window so a press right after wake isn't suppressed, and schedules one
   * catch-up fetch per polled account whose snapshot is already older than its
   * own cadence.
   *
   * The catch-up exists because timers don't advance while the machine sleeps:
   * a 15-minute poll armed at midnight has not come due at breakfast, so
   * without this the menu bar would show last night's percentage until fifteen
   * minutes of *awake* time had passed. It waits `CATCHUP_DELAY_MS` for the
   * network to come back, and goes through the same idle gate as a normal tick.
   *
   * Nothing is fetched for an account no view is polling — a host that wants
   * manual-only refresh still spends no request on a wake.
   */
  markAwake(): void {
    const now = Date.now();
    for (const state of this.accounts.values()) {
      state.lastAttemptAt = 0;
      this.scheduleCatchUp(state, now);
    }
  }

  /**
   * One delayed, idle-gated fetch for `state` if its snapshot is older than its
   * cadence. Shared by wake and resume, and through one timer slot: a wake
   * usually *is* a deck reconnect, so the two arrive together in either order,
   * and each replaces the other's pending catch-up rather than adding a second.
   * The delay is for the network, which a laptop resumes into in all states.
   */
  private scheduleCatchUp(state: AccountState, now: number): void {
    // A fetch already on its way is the catch-up. Skipping here matters
    // because markAwake clears lastAttemptAt, which defeats the 5s floor, so
    // without it a wake landing mid-request would spend a second one five
    // seconds later — and a request in flight reads as "no snapshot yet", the
    // staleness test's most eager branch.
    if (state.inFlight || this.suspended) return;
    const stale = isSnapshotStale({
      now,
      fetchedAt: state.latest?.fetchedAt.getTime(),
      intervalMs: state.autoIntervalMs,
    });
    if (!stale) return;
    if (state.catchUpTimer) clearTimeout(state.catchUpTimer);
    state.catchUpTimer = setTimeout(() => {
      state.catchUpTimer = undefined;
      // Re-arm from here rather than leaving a timer that believes it is
      // mid-interval: this tick is the interval's new starting point.
      this.armAutoTimer(state);
      void this.autoTick(state);
    }, CATCHUP_DELAY_MS + this.stagger((other) => other.catchUpTimer != null, state));
    state.catchUpTimer.unref();
  }

  private sync(): void {
    const accounts = accountsService.list();
    const wanted = new Set(accounts.map((a) => a.slug));
    for (const [slug, state] of this.accounts.entries()) {
      if (!wanted.has(slug)) {
        this.disarmAuto(state);
        this.accounts.delete(slug);
      }
    }
    for (const acct of accounts) {
      if (this.accounts.has(acct.slug)) continue;
      const slug = acct.slug;
      this.accounts.set(slug, {
        slug,
        tokenSource: async () => {
          const t = await accountsService.getAccessToken(slug);
          if (!t) throw new Error(`No stored token for ${slug}`);
          return t;
        },
        inFlight: false,
        lastAttemptAt: 0,
        backoffUntil: 0,
        autoIntervalMs: 0,
      });
    }
    // If we somehow have zero saved accounts but Claude Code is logged in,
    // fall back to a synthetic state that reads the live keychain entry.
    if (this.accounts.size === 0) {
      const slug = "__bootstrap__";
      this.accounts.set(slug, {
        slug,
        tokenSource: async () => (await readClaudeCredentials()).claudeAiOauth.accessToken,
        inFlight: false,
        lastAttemptAt: 0,
        backoffUntil: 0,
        autoIntervalMs: 0,
      });
    }
    // Last, and here rather than at the two call sites: every path that changes
    // which accounts exist ends up in sync(), and a view's cadence request has
    // to reach whatever the active account turned out to be — including one
    // adopted seconds ago, which is why this runs after the loop above.
    this.applyAutoRequests();
  }

  private publish(state: AccountState, snap: QuotaSnapshot): void {
    this.emit(`snapshot:${state.slug}`, snap);
    this.emit("snapshot", snap);
    if (accountsService.activeSlug === state.slug) {
      const aliased = { ...snap, slug: null };
      this.emit("snapshot:active", aliased);
      this.emit("snapshot", aliased);
    }
  }

  private publishError(state: AccountState, error: string, cooldownUntilMs?: number): void {
    // One predicate for both fields. They used to disagree — truthiness for the
    // timestamp, nullish for the reason — so a cooldownUntilMs of 0 would have
    // published a null cooldown with a populated reason, and the tile reads the
    // reason on its own in one place. No caller passes 0 today; the point is
    // that the snapshot cannot describe a cooldown that isn't there.
    const cooling = cooldownUntilMs != null && cooldownUntilMs > 0;
    const snap: QuotaSnapshot = {
      slug: state.slug,
      fiveHour: state.latest?.fiveHour ?? null,
      sevenDay: state.latest?.sevenDay ?? null,
      perModel: state.latest?.perModel ?? {},
      extraUsage: state.latest?.extraUsage,
      fetchedAt: new Date(),
      error,
      cooldownUntil: cooling ? new Date(cooldownUntilMs) : null,
      cooldownReason: cooling ? state.backoffReason : undefined,
    };
    state.latest = snap;
    this.publish(state, snap);
  }
}

export const quotaRegistry = new QuotaRegistry();
