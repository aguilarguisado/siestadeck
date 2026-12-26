import { EventEmitter } from "node:events";
import os from "node:os";

import {
  readClaudeCredentials,
  readGenericPassword,
  snapshotClaudeCredentials,
  writeClaudeCredentials,
  writeGenericPassword,
  type ClaudeCredentials,
} from "./keychain.js";
import {
  colorForIndex,
  decideCredsSource,
  detectCorruptedStashes,
  liveOutranksStash,
  preferLiveOverStash,
  registryFingerprint,
  sameEmail,
  SOFT_ACCOUNT_LIMIT,
  stableOrder,
  type CredsSource,
  type StashEntry,
} from "./accountsPolicy.js";
import { readJsonOr, writeJsonAtomic } from "./atomicJson.js";
import { log } from "./log.js";
import { OAuthRefreshRejected, refreshOAuthToken } from "./oauthRefresh.js";
import { accountsRegistryJson as REGISTRY_PATH } from "./paths.js";

export const PLUGIN_KEYCHAIN_PREFIX = "siestadeck-token";

export type Account = {
  slug: string;
  displayName: string;
  email: string;
  tier: string;
  rateLimitTier: string;
  color: string;
  addedAt: string;
  lastUsedAt: string;
};

type Registry = { accounts: Account[]; activeSlug: string | null };

/**
 * How long to wait, in steps, for another process to write down the token it
 * just won. See `rotatedElsewhere`.
 */
const ROTATION_RECHECK_MS = [400, 1_600];

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function slugify(input: string): string {
  return input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32) || "account";
}

async function readRegistry(): Promise<Registry> {
  return readJsonOr<Registry>(REGISTRY_PATH, { accounts: [], activeSlug: null });
}

/**
 * Write the registry through `writeJsonAtomic`'s temp-file + `rename(2)`, so an
 * interrupted write can never leave a truncated accounts.json behind — which
 * `readRegistry` above would swallow and report as "no accounts at all".
 *
 * No trailing newline: that is the byte layout this file has always had.
 */
async function writeRegistry(reg: Registry): Promise<void> {
  await writeJsonAtomic(REGISTRY_PATH, reg);
}

function keychainServiceFor(slug: string): string {
  return `${PLUGIN_KEYCHAIN_PREFIX}-${slug}`;
}

/** The login in a credential blob, or null. Claude Code can write one without it. */
function tokenOf(creds: ClaudeCredentials | null | undefined): string | null {
  return creds?.claudeAiOauth?.accessToken ?? null;
}

/** The half of `CredsFreshness` that comes from each side of a live/stash pair. */
function freshnessOf(live: ClaudeCredentials, stash: ClaudeCredentials | null) {
  return {
    liveToken: tokenOf(live),
    liveExpiresAt: live.claudeAiOauth?.expiresAt ?? null,
    stashToken: tokenOf(stash),
    stashExpiresAt: stash?.claudeAiOauth?.expiresAt ?? null,
  };
}

function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export class AccountsService extends EventEmitter {
  private registry: Registry = { accounts: [], activeSlug: null };
  private pollTimer?: NodeJS.Timeout;
  /** Serialises `mutateRegistry` / `reload` within this process. See `mutateRegistry`. */
  private chain: Promise<void> = Promise.resolve();
  /**
   * Memoizes `email` resolved from an access token via `/profile`, so identity
   * confirmation costs at most one network call per distinct token. Only
   * *definitive* results are cached (a confirmed email, or an authoritative
   * "no email for this token"); transient failures are never cached so a later
   * tick retries instead of pinning the token to "unconfirmable". Cleared
   * whenever credentials change under us (swap / adopt / capture), and bounded
   * to EMAIL_MEMO_CAP so a long-lived process can't accumulate stale tokens.
   */
  private emailMemo = new Map<string, string | null>();
  private static readonly EMAIL_MEMO_CAP = 16;

  async start(): Promise<void> {
    // Each helper below re-reads the registry itself, so this read is not what
    // feeds them. It is here because `plugin.ts` fires `void
    // accountsService.start()` without awaiting while the host can deliver a
    // key's onWillAppear — and therefore `list()` — at any moment.
    //
    // Queued, not a bare assignment: the host wires device-connect to
    // `reload()`, which can land on the chain while this read is in flight, and
    // an unqueued assignment afterwards would clobber the newer document it
    // just published.
    await this.enqueue(async () => {
      this.registry = await readRegistry();
    });
    await this.reconcilePaletteColors();
    await this.removeCrossWiredStashes();
    await this.adoptCurrentLogin({ intent: "passive" });
    this.emit("changed");
  }

  /**
   * Apply `fn` to the registry **as it exists on disk right now**, then write it
   * back. Every mutation in this class goes through here.
   *
   * *Why re-read.* This process is not the only writer: a second siesta app
   * shares `accounts.json`, and every mutation here rewrites the whole document.
   * Holding the copy read at `start()` and writing it back deletes whatever the
   * other process added since — not as a narrow race, but as the steady state.
   *
   * *This is last-write-wins, deliberately.* It does not make concurrent
   * mutation atomic; it shrinks the window in which an update can be lost from
   * "this process's entire lifetime" to one read-to-rename. That is the right
   * trade because every mutation here is user-initiated and repeatable — losing
   * one costs a second keypress — whereas a cross-process lock would buy a
   * stale-holder liveness problem that is strictly worse: one crashed app and
   * every other app's account list is frozen.
   *
   * *Why the chain.* Before this refactor, two overlapping mutations were safe
   * by accident: they shared one mutable `this.registry`, so the second one's
   * reads observed the first one's uncommitted writes. Handing each call its own
   * freshly-parsed document removes that, and the closures here await keychain
   * writes (a `security(1)` / PowerShell spawn) — long enough for the Login poll
   * to adopt while the user presses Switch Account. Serialising restores the
   * ordering the shared object used to give for free, in-process only, with no
   * lock to go stale.
   *
   * `fn` must not call `mutateRegistry` or `reload` — it would deadlock on this
   * chain. It receives the document to edit; do not reach for `this.registry`
   * inside it.
   *
   * Returns whatever `fn` returns, so a closure that computes a value — the
   * slug it adopted, the row it created — can hand it back directly instead of
   * assigning to a `let` its caller declared. Callers are responsible for
   * emitting `"changed"`: this primitive can adopt another process's document
   * even when `fn` changes nothing, and an unconditional emit from here would
   * both double-fire against the call sites and cost a network refresh
   * (`QuotaRegistry` answers `"changed"` with one).
   */
  private mutateRegistry<T>(fn: (reg: Registry) => T | Promise<T>): Promise<T> {
    return this.enqueue(async () => {
      const fresh = await readRegistry();
      const before = registryFingerprint(fresh);
      this.registry = fresh;
      // `fresh`, never `this.registry`: the field can be reassigned by another
      // queued operation while `fn` is suspended on a keychain write, and
      // fingerprinting or writing the field would then persist a document this
      // closure never touched.
      const result = await fn(fresh);
      if (registryFingerprint(fresh) !== before) await writeRegistry(fresh);
      return result;
    });
  }

  /**
   * Run `op` after every previously queued registry operation has settled.
   *
   * The *stored* chain must stay resolved even when `op` rejects — `swap`
   * legitimately throws on an unknown slug — or every operation queued behind it
   * would reject too. The rejection still reaches the caller via `run`.
   */
  private enqueue<T>(op: () => Promise<T>): Promise<T> {
    const run = this.chain.then(op);
    this.chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /**
   * Re-read the registry from disk and emit `"changed"` only if it actually
   * differs from what this process is serving.
   *
   * For a host to call when another process may have written: on wake, on
   * device connect. The suppression is load-bearing rather than tidy —
   * `QuotaRegistry` answers `"changed"` by clearing auth backoffs and firing a
   * network refresh, so emitting on an unchanged document would spend an API
   * call every time a laptop lid opened.
   *
   * Compares disk against `this.registry` rather than a stored `lastFingerprint`
   * field (the `activeSession.ts` pattern) on purpose: here `this.registry` *is*
   * the record of what consumers were last served, so a stored fingerprint would
   * be a second source of truth that every `mutateRegistry` call desynchronises.
   *
   * Returns true when something changed.
   */
  async reload(): Promise<boolean> {
    // Queued on the same chain as mutateRegistry: an unserialised assignment to
    // `this.registry` here would publish a document an in-flight mutation is
    // about to supersede. Reads only — adopting another process's document is
    // not a reason to write it back.
    const changed = await this.enqueue(async () => {
      const next = await readRegistry();
      if (registryFingerprint(next) === registryFingerprint(this.registry)) return false;
      this.registry = next;
      return true;
    });
    if (changed) this.emit("changed");
    return changed;
  }

  private async reconcilePaletteColors(): Promise<void> {
    // No `changed` flag: mutateRegistry fingerprints the document and skips the
    // write when nothing moved.
    await this.mutateRegistry((reg) => {
      reg.accounts.forEach((acc, idx) => {
        acc.color = colorForIndex(idx);
      });
    });
  }

  /**
   * Every account, oldest first. The order is stable across swaps by design —
   * see `stableOrder`; the round-robin in the Switch Account key and the PI
   * dropdown both walk this sequence, so it must not depend on recency.
   *
   * Rows are copies. `this.registry` is replaced wholesale by every mutation,
   * so a live reference handed to a caller would silently detach from the
   * registry it came from at the next await.
   */
  list(): Account[] {
    return stableOrder(this.registry.accounts).map((a) => ({ ...a }));
  }

  get activeSlug(): string | null {
    return this.registry.activeSlug;
  }

  /** Whether `slug` is the account Claude Code is signed in to. */
  isActive(slug: string): boolean {
    return this.registry.activeSlug === slug;
  }

  /** A copy of the account, or undefined. See `list()` for why it is a copy. */
  get(slug: string): Account | undefined {
    const found = this.registry.accounts.find((a) => a.slug === slug);
    return found ? { ...found } : undefined;
  }

  async getAccessToken(slug: string): Promise<string | null> {
    const { creds } = await this.resolveCreds(slug);
    return creds?.claudeAiOauth?.accessToken ?? null;
  }

  private async readStash(slug: string): Promise<ClaudeCredentials | null> {
    try {
      const raw = await readGenericPassword(keychainServiceFor(slug));
      return JSON.parse(raw) as ClaudeCredentials;
    } catch {
      return null;
    }
  }

  /**
   * Memoized `/profile` email lookup — at most one network call per token.
   * A transient `/profile` failure (network error, 5xx, 429) surfaces as a
   * throw from `fetchEmail` and is deliberately NOT cached: we return null for
   * this call but leave the memo empty so the next tick can retry.
   */
  private async resolveEmail(token: string): Promise<string | null> {
    if (this.emailMemo.has(token)) return this.emailMemo.get(token) ?? null;
    let email: string | null;
    try {
      email = await this.fetchEmail(token);
    } catch {
      return null; // transient — don't memoize, retry later
    }
    this.rememberEmail(token, email);
    return email;
  }

  /** Cache a definitive email result, evicting the oldest entry past the cap. */
  private rememberEmail(token: string, email: string | null): void {
    if (this.emailMemo.size >= AccountsService.EMAIL_MEMO_CAP && !this.emailMemo.has(token)) {
      const oldest = this.emailMemo.keys().next().value;
      if (oldest !== undefined) this.emailMemo.delete(oldest);
    }
    this.emailMemo.set(token, email);
  }

  /**
   * Resolve the credentials to use for `slug`, and report where they came from.
   *
   * The live `Claude Code-credentials` entry is shared with the running Claude
   * Code process, which can rotate a DIFFERENT account's token into it (e.g.
   * you swapped in Siesta but didn't restart Claude Code). So for the active
   * (Siesta-selected) account we use the live entry only when it's provably
   * ours: identical access token, or a memoized `/profile` lookup confirming
   * its email. Otherwise — and for every inactive slug — we use the account's
   * own stash.
   *
   * Side effect: when the live entry is confirmed ours and fresher than the
   * stash, we mirror it back so a later swap restores current credentials.
   */
  private async resolveCreds(
    slug: string,
    opts: { checkLive?: boolean } = {},
  ): Promise<{ creds: ClaudeCredentials | null; source: CredsSource | "none"; adopted: boolean }> {
    const acct = this.get(slug);
    // Sample the selection once, alongside the account: `this.registry` is
    // replaced wholesale by any queued mutation, so re-reading the field after
    // the awaits below could mix two different documents into one decision.
    const isActive = this.registry.activeSlug === slug;
    const stash = await this.readStash(slug);
    const stashToken = tokenOf(stash);

    if (isActive || opts.checkLive) {
      const live = await this.readLive();
      const liveToken = tokenOf(live);
      // Not selected here, yet possibly the login on file all the same: someone
      // ran `claude auth login` by hand, and Claude Code has been renewing it
      // since. Only a live entry that outlives the stash is worth an identity
      // check, because an older one is a login we have already moved past.
      const plausible = isActive || (live != null && liveOutranksStash(freshnessOf(live, stash)));
      if (live && liveToken && plausible) {
        let confirmedLiveEmail: string | null | undefined;
        if (stashToken == null || liveToken !== stashToken) {
          confirmedLiveEmail = await this.resolveEmail(liveToken);
        }
        const source = decideCredsSource({
          liveToken,
          stashToken,
          confirmedLiveEmail,
          accountEmail: acct?.email ?? null,
        });
        if (source === "live") {
          await this.mirrorIntoStash(slug, live, stashToken);
          return { creds: live, source: "live", adopted: liveToken !== stashToken };
        }
      }
    }

    return { creds: stash, source: stash ? "stash" : "none", adopted: false };
  }

  /** The login Claude Code is using, or null when it can't be read. */
  private async readLive(): Promise<ClaudeCredentials | null> {
    try {
      return await readClaudeCredentials();
    } catch {
      return null;
    }
  }

  /**
   * Sign Claude Code in with `creds`, leaving everything in that entry which is
   * not the account's login where it was — see `ClaudeCredentials`.
   */
  private async writeLive(creds: ClaudeCredentials): Promise<void> {
    const live = await this.readLive();
    // Swaps used to carry the whole entry along, so a stash can still be holding
    // MCP sign-ins. Hand them back, unless the entry has newer ones.
    await writeClaudeCredentials(
      os.userInfo().username,
      JSON.stringify({ ...creds, ...live, claudeAiOauth: creds.claudeAiOauth }),
    );
  }

  private async mirrorIntoStash(
    slug: string,
    live: ClaudeCredentials,
    stashToken: string | null,
  ): Promise<void> {
    if (stashToken === tokenOf(live)) return;
    try {
      await this.stashCreds(slug, live);
    } catch (err) {
      log().warn(`accounts[${slug}]: mirror-back failed: ${describeError(err)}`);
    }
  }

  /**
   * Mint a fresh access_token for `slug` by redeeming its freshest available
   * refresh_token against Anthropic's OAuth endpoint, then write the result
   * back to the per-account stash — and to the live `Claude Code-credentials`
   * entry only when that entry is confirmed to belong to this account
   * (`source === "live"`). Refreshing an account whose live entry belongs to a
   * different account updates the stash alone, so we never clobber the token a
   * running Claude Code is using.
   *
   * A refresh token can be redeemed once, and we are not the only ones holding
   * it: the other siesta app reads the same stash, and Claude Code itself holds
   * the live copy. So the token is only spent when nobody has already done it
   * for us, and losing the race is not treated as losing the login.
   *
   * Returns true on success, false otherwise. Failure reasons are logged so
   * the 30-minute auth-expired backoff (`UNAUTHORIZED_BACKOFF_MS`) is never
   * a black box.
   */
  async refreshTokenFor(slug: string): Promise<boolean> {
    if (slug === "__bootstrap__") return false;
    const { creds, source, adopted } = await this.resolveCreds(slug, { checkLive: true });
    const oauth = creds?.claudeAiOauth;
    // Claude Code had renewed this login and we had not noticed. The caller
    // failed with the old token; the one just mirrored may well be good.
    if (adopted && oauth && (oauth.expiresAt ?? 0) > Date.now()) return true;
    if (!creds || !oauth?.refreshToken) {
      log().warn(`accounts[${slug}]: refresh skipped — no usable refresh_token`);
      return false;
    }
    let refreshed;
    try {
      refreshed = await refreshOAuthToken(oauth.refreshToken);
    } catch (err) {
      if (err instanceof OAuthRefreshRejected && (await this.rotatedElsewhere(slug, oauth.accessToken))) {
        log().info(`accounts[${slug}]: another process had already renewed this login`);
        return true;
      }
      log().warn(`accounts[${slug}]: refresh rejected by Anthropic (${source}): ${describeError(err)}`);
      return false;
    }
    const next: ClaudeCredentials = {
      ...creds,
      claudeAiOauth: {
        ...oauth,
        accessToken: refreshed.accessToken,
        refreshToken: refreshed.refreshToken,
        expiresAt: refreshed.expiresAt,
      },
    };
    try {
      await this.stashCreds(slug, next);
      // Only write back to the live entry when it currently belongs to this
      // account (source === "live"). Otherwise we'd clobber a different
      // account's live credentials that Claude Code is actively using.
      if (source === "live") {
        this.emailMemo.delete(oauth.accessToken);
        await this.writeLive(next);
      }
    } catch (err) {
      log().warn(`accounts[${slug}]: refresh write-back failed: ${describeError(err)}`);
      return false;
    }
    return true;
  }

  /**
   * Whether the login for `slug` has changed since `spentToken` was read, giving
   * whoever changed it a moment to finish writing.
   *
   * Both siesta apps poll every account, and both catch up a few seconds after
   * the machine wakes — which is also when the tokens have expired. They redeem
   * the same single-use refresh token at the same instant and Anthropic turns
   * one of them down. For the one turned down, the login isn't lost: it is being
   * written by the other. Without this check it would show LOG IN for half an
   * hour on an account that is fine.
   */
  private async rotatedElsewhere(slug: string, spentToken: string): Promise<boolean> {
    for (const wait of ROTATION_RECHECK_MS) {
      await sleep(wait);
      const token = tokenOf((await this.resolveCreds(slug, { checkLive: true })).creds);
      if (token && token !== spentToken) return true;
    }
    return false;
  }

  /**
   * True when `reg`'s `activeSlug` points at an account that still exists.
   *
   * Takes the document explicitly rather than reading `this.registry`: this is
   * called from inside a mutation closure, where the only correct subject is the
   * freshly-read document, and an implicit `this.registry` read would be correct
   * only by coincidence.
   */
  private hasValidSelection(reg: Registry): boolean {
    return reg.activeSlug != null && reg.accounts.some((a) => a.slug === reg.activeSlug);
  }

  /**
   * Read whatever credentials Claude Code currently has and merge them into our
   * registry. The credentials always belong to the matched email, so re-stashing
   * onto that account is safe and keeps it current.
   *
   * Whether this *changes the selection* depends on `intent`:
   *  - `"explicit"` — a deliberate Siesta login/add-account → always make the
   *    adopted account active.
   *  - `"passive"` — startup reconcile → only set the active account when there
   *    is no valid selection yet (genuine first run). An existing selection is
   *    sticky: Siesta keeps showing the account *you* picked even if Claude Code
   *    is currently logged in to a different one.
   *
   * Returns the resulting active slug, or null if there were no live credentials.
   */
  private async adoptCurrentLogin(opts: {
    displayName?: string;
    intent: "passive" | "explicit";
  }): Promise<string | null> {
    const creds = await this.readLive();
    if (!creds) return null;
    // Memoized: the Login poll retries a write it could not adopt on every tick,
    // and a dead token must cost one /profile call, not one every two seconds.
    // A transient failure is not memoized, so that retry still reaches the
    // network. `?.`: a blob Claude Code wrote without a login in it is "not a
    // login yet", not a crash.
    const token = tokenOf(creds);
    const email = token ? await this.resolveEmail(token) : null;
    if (!email) return null;
    this.emailMemo.clear();
    // Everything from here down decides against the registry, so it all belongs
    // inside the closure — including `hasValidSelection`. Computed outside, its
    // answer would be applied to a document it never saw: a process whose
    // in-memory copy is empty would conclude "no selection yet" and overwrite
    // the deliberate pick already recorded in the other process's document,
    // breaking the sticky-selection rule this method's contract promises.
    return await this.mutateRegistry<string | null>(async (reg) => {
      const setActive = opts.intent === "explicit" || !this.hasValidSelection(reg);
      const existing = reg.accounts.find((a) => sameEmail(a.email, email));
      if (existing) {
        await this.stashCreds(existing.slug, creds);
        if (setActive) {
          reg.activeSlug = existing.slug;
          existing.lastUsedAt = new Date().toISOString();
        }
        return reg.activeSlug;
      }
      const baseName = opts.displayName?.trim() || email.split("@")[0] || "account";
      const slug = this.uniqueSlug(reg, slugify(baseName));
      const acct: Account = {
        slug,
        displayName: baseName,
        email,
        tier: creds.claudeAiOauth.subscriptionType,
        rateLimitTier: creds.claudeAiOauth.rateLimitTier,
        color: colorForIndex(reg.accounts.length),
        addedAt: new Date().toISOString(),
        lastUsedAt: new Date().toISOString(),
      };
      reg.accounts.push(acct);
      this.warnIfCrowded(reg);
      if (setActive) reg.activeSlug = slug;
      // Stash before the registry row that names it is written: an orphan
      // registry row renders as a broken account until the user re-logs in,
      // whereas an orphan stash is invisible. Costs a keychain spawn inside the
      // read-to-rename window, which the in-process chain makes free of races.
      await this.stashCreds(slug, creds);
      return reg.activeSlug;
    });
  }

  /**
   * The registry has no hard limit; this only surfaces an implausibly large one
   * in the logs, where it usually means accounts are being created that the user
   * did not intend. Nothing is refused or removed.
   */
  private warnIfCrowded(reg: Registry): void {
    const n = reg.accounts.length;
    if (n > SOFT_ACCOUNT_LIMIT) {
      log().warn(
        `accounts: ${n} accounts in the registry (past the ${SOFT_ACCOUNT_LIMIT} soft limit) — colors now repeat`,
      );
    }
  }

  /**
   * Remove cross-wired accounts left by the old desync bug, where one account's
   * per-account stash was overwritten with another account's credentials. Two
   * accounts sharing an access token is unambiguous corruption. We keep the
   * true owner (resolved via `/profile`) and drop the rest from the registry —
   * a corrupt stash can never be made correct in place, so the cleanest remedy
   * is to log the account out of Siesta and let the user re-add it via Login,
   * which captures fresh, correct credentials.
   *
   * Removal requires *proof*: a group whose owner `/profile` couldn't identify
   * is left completely alone and re-checked on the next start. Deleting on an
   * unresolved lookup meant every offline start wiped both halves of a duplicate
   * pair — accounts vanishing was the bug, not the cleanup.
   *
   * Clears `activeSlug` if it pointed at a removed account; the subsequent
   * passive adopt then re-selects whatever Claude Code is actually logged in to.
   */
  private async removeCrossWiredStashes(): Promise<void> {
    const entries: StashEntry[] = [];
    // `addedAt` is captured here, from the same rows the verdict below is
    // computed about — not re-read afterwards. See the note at the deletion.
    const addedAt = new Map<string, string>();
    for (const acct of this.registry.accounts) {
      addedAt.set(acct.slug, acct.addedAt);
      const stash = await this.readStash(acct.slug);
      entries.push({
        slug: acct.slug,
        token: tokenOf(stash),
        email: acct.email,
      });
    }
    const counts = new Map<string, number>();
    for (const e of entries) if (e.token) counts.set(e.token, (counts.get(e.token) ?? 0) + 1);
    const resolved: Record<string, string | null> = {};
    for (const [token, n] of counts) {
      if (n >= 2) resolved[token] = await this.resolveEmail(token);
    }
    const { flag, unresolved } = detectCorruptedStashes(entries, resolved);
    if (unresolved.length > 0) {
      log().warn(
        `accounts: duplicate stashes whose owner could not be confirmed (offline?) — left untouched, will re-check: ${unresolved.join(", ")}`,
      );
    }
    if (flag.length === 0) return;
    // The verdict above cost a keychain read per account plus a /profile call
    // per duplicate — seconds, during which another process can remove a flagged
    // account and re-add it healthy via Login. Deleting on the strength of an
    // expired proof is exactly the "accounts vanishing" failure this method's
    // `unresolved` handling exists to prevent, so pin each verdict to the row it
    // was made about. A re-added account always gets a fresh `addedAt`.
    //
    // Taken from the `addedAt` map built alongside `entries`, not re-read from
    // `this.registry` here: the field can be reassigned by a queued mutation
    // during the awaits above, which would pin the verdict to a row from a
    // document the proof was never about — including the healthy re-added row
    // this pin exists to spare.
    const flaggedAt = new Map(flag.map((slug) => [slug, addedAt.get(slug)] as const));
    const dropped = await this.mutateRegistry((reg) => {
      const removed: string[] = [];
      const stillCorrupt = (a: Account): boolean =>
        flaggedAt.has(a.slug) && flaggedAt.get(a.slug) === a.addedAt;
      reg.accounts = reg.accounts.filter((a) => {
        if (!stillCorrupt(a)) return true;
        removed.push(a.slug);
        return false;
      });
      if (reg.activeSlug && removed.includes(reg.activeSlug)) reg.activeSlug = null;
      return removed;
    });
    if (dropped.length === 0) return;
    log().warn(`accounts: removed cross-wired accounts (re-add via Login): ${dropped.join(", ")}`);
  }

  /**
   * Watch the `Claude Code-credentials` keychain entry and adopt whatever
   * lands there once it changes (or appears for the first time). Used by
   * the Login button: spawns a terminal running `claude auth login` and
   * this method picks up the resulting credentials after the user
   * completes the OAuth flow.
   *
   * Captures the current credential blob as a baseline first; every read that
   * differs from it is offered to adoption, and the watch ends only when one is
   * adopted. Polls every `intervalMs` (default 2000ms) and gives up after
   * `timeoutMs` (default 3 minutes). The optional `displayName` is used as the
   * label if the resulting account is new to the registry.
   *
   * *Why not stop at the first change.* A changed entry is not proof the OAuth
   * flow finished: Claude Code rewrites the entry for its own reasons while
   * still holding the dead token, and `/profile` can be briefly unreachable
   * right as the real login lands. Stopping there let the login arrive seconds
   * later with nothing watching, and left the quota tile on LOG IN for the rest
   * of its 30-minute auth backoff.
   *
   * Subsequent calls cancel any prior poll loop.
   */
  pollForNewLogin(
    displayName?: string,
    opts: { timeoutMs?: number; intervalMs?: number } = {},
  ): void {
    const timeoutMs = opts.timeoutMs ?? 180_000;
    const intervalMs = opts.intervalMs ?? 2_000;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
    const startedAt = Date.now();
    // `undefined` until the baseline read lands. Comparing against a baseline
    // not yet taken would offer the login already on file as the new one.
    let baseline: string | null | undefined;
    void snapshotClaudeCredentials().then((v) => (baseline = v));
    // An adoption spends a keychain read and a /profile call, which can outlast
    // the interval; a second tick must not start a second adoption meanwhile.
    let busy = false;
    const stop = (): void => {
      clearInterval(timer);
      // Only our own: a later call may already have replaced us.
      if (this.pollTimer === timer) this.pollTimer = undefined;
    };
    const tick = async (): Promise<void> => {
      // Ahead of the guard below: a keychain read or /profile call that never
      // settles would otherwise hold `busy`, or the baseline, and keep the poll
      // alive for good. An adoption already in flight still finishes.
      if (Date.now() - startedAt > timeoutMs) return stop();
      if (busy || baseline === undefined) return;
      busy = true;
      try {
        const current = await snapshotClaudeCredentials();
        if (current != null && current !== baseline) {
          const slug = await this.adoptCurrentLogin({ displayName, intent: "explicit" });
          if (slug) {
            stop();
            this.emit("changed");
          }
        }
      } finally {
        busy = false;
      }
    };
    const timer = setInterval(() => void tick(), intervalMs);
    timer.unref();
    this.pollTimer = timer;
  }

  /** Takes `reg` explicitly — see `hasValidSelection` for why. */
  private uniqueSlug(reg: Registry, base: string): string {
    if (!reg.accounts.some((a) => a.slug === base)) return base;
    for (let i = 2; i < 100; i++) {
      const candidate = `${base}-${i}`;
      if (!reg.accounts.some((a) => a.slug === candidate)) return candidate;
    }
    return `${base}-${Date.now()}`;
  }

  private async stashCreds(slug: string, creds: unknown): Promise<void> {
    await writeGenericPassword(
      keychainServiceFor(slug),
      slug,
      JSON.stringify(creds),
    );
  }

  /**
   * Resolve the account email for an access token via `/profile`.
   *
   * Returns the email on success, or `null` when the endpoint *authoritatively*
   * has no email for this token — a 2xx response without one, or a 401/403 that
   * rejects the token outright (retrying changes neither, so both are safe to
   * cache). THROWS on a *transient* failure (network error, 5xx, 429, malformed
   * body) so callers can distinguish "confirmed: not this account" from
   * "couldn't reach the server" and avoid caching the latter.
   */
  private async fetchEmail(token: string): Promise<string | null> {
    let res: Awaited<ReturnType<typeof fetch>>;
    try {
      res = await fetch("https://api.anthropic.com/api/oauth/profile", {
        headers: {
          Authorization: `Bearer ${token}`,
          "anthropic-beta": "oauth-2025-04-20",
        },
      });
    } catch (err) {
      throw new Error(`profile lookup failed: ${describeError(err)}`);
    }
    if (res.status === 401 || res.status === 403) return null; // token authoritatively rejected
    if (!res.ok) throw new Error(`profile lookup failed: HTTP ${res.status}`); // 5xx / 429 → transient
    const data = (await res.json()) as { account?: { email?: string } };
    return data.account?.email ?? null;
  }

  /**
   * Swap the active account by writing its stashed credentials back into the
   * keychain entry that Claude Code reads from. Atomic from Claude Code's
   * perspective since `security add-generic-password -U` overwrites in place.
   */
  async swap(slug: string): Promise<void> {
    const acct = this.get(slug);
    if (!acct) throw new Error(`Unknown account: ${slug}`);
    const live = await this.readLive();
    if (live && (await this.liveBeatsStash(live, acct))) {
      // The live entry already *is* this account, and newer — adopt it instead
      // of swapping a retired credential in over the top of it.
      await this.stashCreds(slug, live);
    } else {
      const stash = JSON.parse(await readGenericPassword(keychainServiceFor(slug))) as ClaudeCredentials;
      if (live) await this.rescueLive(live, slug);
      await this.writeLive(stash);
    }
    this.emailMemo.clear();
    const orphaned = await this.mutateRegistry((reg) => {
      // Re-find in the fresh document: `acct` above belongs to the graph this
      // process held before the read, and stamping it would write nothing.
      const row = reg.accounts.find((a) => a.slug === slug);
      // Another process removed the account while we were writing credentials.
      // Setting `activeSlug` anyway would leave the registry naming a row that
      // does not exist — permanently invalid selection, an empty tile, and no
      // way back except a manual re-add. The live credentials we just wrote are
      // the ones the user asked for, so they stand; the selection does not.
      //
      // Reported by returning, not by throwing: `mutateRegistry` writes *after*
      // `fn`, so a throw here would roll back the `activeSlug = null` that stops
      // the registry naming the account we just swapped away from, and leave the
      // stale selection on disk describing a session it no longer owns.
      if (!row) {
        reg.activeSlug = null;
        return true;
      }
      row.lastUsedAt = new Date().toISOString();
      reg.activeSlug = slug;
      return false;
    });
    // Emitted on both paths: the selection moved either way, and consumers that
    // skipped the update would keep rendering the old account's quota against
    // credentials that now belong to another.
    this.emit("changed");
    if (orphaned) throw new Error(`Account removed while swapping: ${slug}`);
    this.emit("swapped", slug);
  }

  /**
   * Whether swapping `acct`'s stash in over `live` would be a downgrade — see
   * `preferLiveOverStash` for why a merely-older stash is in fact a *retired*
   * one. False whenever the stash is the right thing to write, which is the
   * normal case for every account that isn't the one Claude Code is currently
   * signed in to.
   *
   * A `/profile` lookup is only spent when the live entry could plausibly win
   * (different token, later expiry), and it's memoized per token.
   */
  private async liveBeatsStash(live: ClaudeCredentials, acct: Account): Promise<boolean> {
    const freshness = freshnessOf(live, await this.readStash(acct.slug));
    // Freshness disqualifies the live entry for free; only then pay for identity.
    if (!freshness.liveToken || !liveOutranksStash(freshness)) return false;
    const confirmedLiveEmail = await this.resolveEmail(freshness.liveToken);
    return preferLiveOverStash({ ...freshness, confirmedLiveEmail, accountEmail: acct.email });
  }

  /**
   * Save the login about to be overwritten into its owner's stash, when the
   * stash is behind it.
   *
   * Claude Code renews the live entry on its own, and we only mirror that when
   * something reads the account. Swapping away inside that gap threw the renewed
   * login out and kept the retired one, so the account came back as LOG IN the
   * next time it was wanted.
   */
  private async rescueLive(live: ClaudeCredentials, incoming: string): Promise<void> {
    const token = tokenOf(live);
    if (!token) return;
    // The usual case, settled without the network: it is the outgoing account's
    // login and its stash already has it.
    const outgoing = this.registry.activeSlug;
    if (outgoing && tokenOf(await this.readStash(outgoing)) === token) return;
    const email = await this.resolveEmail(token);
    if (!email) {
      log().warn("accounts: could not tell whose login is being replaced (offline?) — it was not saved");
      return;
    }
    const owner = this.registry.accounts.find((a) => sameEmail(a.email, email));
    if (!owner || owner.slug === incoming) return;
    if (!liveOutranksStash(freshnessOf(live, await this.readStash(owner.slug)))) return;
    await this.stashCreds(owner.slug, live);
  }

  /** The shell command that signs Claude Code in, prefilling `slug`'s address if given. */
  loginCommand(slug?: string): string {
    const email = slug != null ? this.get(slug)?.email : undefined;
    // Goes into a terminal, and on Windows there is no quoting worth trusting, so
    // an address is only passed on when it could not mean anything to a shell.
    const safe = email != null && /^[\w.+-]+@[\w.-]+$/.test(email);
    return safe ? `claude auth login --email ${email}` : "claude auth login";
  }

  /**
   * Captures whatever credentials Claude Code currently has and saves them
   * under a new account slug. Called after the user completes an OAuth flow
   * we kicked off, or manually after a `claude auth login` they ran themselves.
   */
  async captureCurrentAs(displayName: string): Promise<Account> {
    const creds = await readClaudeCredentials();
    let resolved: string | null = null;
    try {
      resolved = await this.fetchEmail(creds.claudeAiOauth.accessToken);
    } catch {
      resolved = null; // transient /profile failure — fall back to a placeholder
    }
    const email = resolved ?? `${displayName}@unknown`;
    this.emailMemo.clear();
    // The slug and the palette colour both depend on what is in the registry
    // *now*, and the stash is named after the slug — so all three go inside.
    const acct = await this.mutateRegistry(async (reg) => {
      const slug = this.uniqueSlug(reg, slugify(displayName || email.split("@")[0] || "account"));
      const row: Account = {
        slug,
        displayName,
        email,
        tier: creds.claudeAiOauth.subscriptionType,
        rateLimitTier: creds.claudeAiOauth.rateLimitTier,
        color: colorForIndex(reg.accounts.length),
        addedAt: new Date().toISOString(),
        lastUsedAt: new Date().toISOString(),
      };
      await this.stashCreds(slug, creds);
      reg.accounts.push(row);
      this.warnIfCrowded(reg);
      reg.activeSlug = slug;
      return row;
    });
    this.emit("changed");
    return acct;
  }

  async remove(slug: string): Promise<void> {
    await this.mutateRegistry((reg) => {
      reg.accounts = reg.accounts.filter((a) => a.slug !== slug);
      if (reg.activeSlug === slug) reg.activeSlug = null;
    });
    this.emit("changed");
  }
}

export const accountsService = new AccountsService();
