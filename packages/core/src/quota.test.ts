import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Pins QuotaRegistry's backoff state machine through the only surface a host
// can see: the snapshots it emits and what refresh() does next. Deliberately
// not reaching into the private per-account state — these tests exist so the
// setBackoff/clearBackoff collapse can be shown to change nothing, and a test
// that asserts on field assignments would just restate the implementation.

// A lazy getter rather than a hoisted instance: vi.hoisted runs before the
// imports, so EventEmitter isn't in scope there yet. quota.ts only touches
// accountsService from inside its methods, so resolving it per access is safe
// and gives each test a fresh emitter with no listeners left over.
const { accountsBox } = vi.hoisted(() => ({
  accountsBox: { current: undefined as unknown as AccountsMock },
}));

vi.mock("./accounts.js", () => ({
  get accountsService() {
    return accountsBox.current;
  },
}));

type AccountsMock = EventEmitter & {
  list: ReturnType<typeof vi.fn>;
  getAccessToken: ReturnType<typeof vi.fn>;
  refreshTokenFor: ReturnType<typeof vi.fn>;
  activeSlug: string | null;
  activeSlugIn: ReturnType<typeof vi.fn>;
  isActive: ReturnType<typeof vi.fn>;
};

function makeAccountsMock(): AccountsMock {
  const emitter = new EventEmitter() as AccountsMock;
  emitter.list = vi.fn(() => [{ slug: "ada", addedAt: "2026-01-01T00:00:00Z" }]);
  emitter.getAccessToken = vi.fn().mockResolvedValue("tok-1");
  emitter.refreshTokenFor = vi.fn().mockResolvedValue(false);
  Object.defineProperty(emitter, "activeSlug", { configurable: true, get: () => "ada" });
  emitter.activeSlugIn = vi.fn(() => null);
  emitter.isActive = vi.fn((slug: string) => slug === emitter.activeSlug);
  return emitter;
}

const { idleMock } = vi.hoisted(() => ({ idleMock: vi.fn() }));
vi.mock("./idle.js", () => ({ isClaudeIdle: idleMock }));

const { readClaudeCredentialsMock } = vi.hoisted(() => ({
  readClaudeCredentialsMock: vi.fn(),
}));
vi.mock("./keychain.js", () => ({ readClaudeCredentials: readClaudeCredentialsMock }));

const { QuotaRegistry } = await import("./quota.js");
const { CATCHUP_DELAY_MS } = await import("./quotaPolicy.js");

// The endpoint reports utilization as a percentage; asWindow divides by 100.
const USAGE = {
  five_hour: { utilization: 25, resets_at: "2026-09-15T12:00:00Z" },
  seven_day: { utilization: 50, resets_at: "2026-09-20T12:00:00Z" },
};

function okResponse(body: unknown = USAGE) {
  return { ok: true, status: 200, headers: new Headers(), json: async () => body };
}
function errResponse(status: number, headers: Record<string, string> = {}) {
  return { ok: false, status, headers: new Headers(headers), json: async () => ({}) };
}

let fetchMock: ReturnType<typeof vi.fn>;
let accountsMock: AccountsMock;

beforeEach(() => {
  accountsMock = makeAccountsMock();
  accountsBox.current = accountsMock;
  idleMock.mockReset().mockResolvedValue(false);
  // Default: nobody is logged in to Claude Code, so the synthetic bootstrap
  // account has no token to offer. Tests that care override it.
  readClaudeCredentialsMock.mockReset().mockRejectedValue(new Error("no live creds"));
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

/** The snapshot a refresh publishes, captured off the per-slug event. */
function captureSnapshots(reg: InstanceType<typeof QuotaRegistry>, slug = "ada") {
  const seen: Record<string, unknown>[] = [];
  reg.on(`snapshot:${slug}`, (s: Record<string, unknown>) => seen.push(s));
  return seen;
}

describe("429 → rate backoff", () => {
  it("publishes a rate cooldown and stops hitting the network until it expires", async () => {
    const reg = new QuotaRegistry();
    reg.start();
    const seen = captureSnapshots(reg);

    fetchMock.mockResolvedValueOnce(errResponse(429, { "retry-after": "60" }));
    await reg.refresh("ada");

    const first = seen.at(-1)!;
    expect(first.cooldownReason).toBe("rate");
    expect(first.cooldownUntil).toBeInstanceOf(Date);
    expect(String(first.error)).toMatch(/WAIT/i);

    // A second press inside the window must not spend a request. (Also inside
    // the 5s coalesce, so advance past that to prove it is the backoff talking.)
    vi.setSystemTime(Date.now() + 10_000);
    await reg.refresh("ada");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(seen.at(-1)!.cooldownReason).toBe("rate");
  });

  it("never lets re-authentication clear a rate backoff", async () => {
    // A 429 is a verdict on the caller, not on the credential — no amount of
    // signing in again earns the quota back.
    const reg = new QuotaRegistry();
    reg.start();

    fetchMock.mockResolvedValueOnce(errResponse(429, { "retry-after": "60" }));
    await reg.refresh("ada");
    expect(fetchMock).toHaveBeenCalledTimes(1);

    accountsMock.getAccessToken.mockResolvedValue("a-brand-new-token");
    vi.setSystemTime(Date.now() + 10_000);
    await reg.refresh("ada");

    expect(fetchMock).toHaveBeenCalledTimes(1); // still parked
  });
});

describe("401 → auth backoff", () => {
  it("parks the account against the failed token when the refresh cannot recover it", async () => {
    const reg = new QuotaRegistry();
    reg.start();
    const seen = captureSnapshots(reg);

    fetchMock.mockResolvedValueOnce(errResponse(401));
    accountsMock.refreshTokenFor.mockResolvedValue(false);
    await reg.refresh("ada");

    const snap = seen.at(-1)!;
    expect(snap.cooldownReason).toBe("auth");
    expect(String(snap.error)).toMatch(/auth expired \(401\)/);
  });

  it("recovers without backing off when the token refresh works", async () => {
    const reg = new QuotaRegistry();
    reg.start();
    const seen = captureSnapshots(reg);

    fetchMock.mockResolvedValueOnce(errResponse(401)).mockResolvedValueOnce(okResponse());
    accountsMock.refreshTokenFor.mockResolvedValue(true);
    accountsMock.getAccessToken
      .mockResolvedValueOnce("tok-1")
      .mockResolvedValue("tok-2-minted");

    await reg.refresh("ada");

    const snap = seen.at(-1)!;
    expect(snap.error).toBeUndefined();
    expect(snap.cooldownUntil).toBeNull();
    expect(snap.fiveHour).toEqual({ utilization: 0.25, resetsAt: new Date("2026-09-15T12:00:00Z") });
  });

  it("drops the auth backoff as soon as a different credential is on file", async () => {
    const reg = new QuotaRegistry();
    reg.start();

    fetchMock.mockResolvedValueOnce(errResponse(401));
    await reg.refresh("ada");
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // The user signed in again: the account now resolves to a new token, so the
    // backoff describes a credential that is no longer on file.
    accountsMock.getAccessToken.mockResolvedValue("tok-after-relogin");
    fetchMock.mockResolvedValueOnce(okResponse());
    vi.setSystemTime(Date.now() + 10_000);
    const snap = await reg.refresh("ada");

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(snap?.error).toBeUndefined();
  });

  it("keeps the backoff when the very same credential is still on file", async () => {
    const reg = new QuotaRegistry();
    reg.start();

    fetchMock.mockResolvedValueOnce(errResponse(401));
    await reg.refresh("ada");

    vi.setSystemTime(Date.now() + 10_000);
    await reg.refresh("ada");
    expect(fetchMock).toHaveBeenCalledTimes(1); // nothing changed — stay parked
  });
});

describe("success clears everything", () => {
  it("lets the next refresh straight through after a recovery", async () => {
    const reg = new QuotaRegistry();
    reg.start();

    fetchMock.mockResolvedValueOnce(errResponse(429, { "retry-after": "1" }));
    await reg.refresh("ada");

    // Past both the 1s retry-after floor... (computeBackoffMs clamps to a 1min
    // minimum, so step past that) and the coalesce window.
    vi.setSystemTime(Date.now() + 61_000);
    fetchMock.mockResolvedValueOnce(okResponse());
    const ok = await reg.refresh("ada");
    expect(ok?.cooldownUntil).toBeNull();
    expect(ok?.cooldownReason).toBeUndefined();

    vi.setSystemTime(Date.now() + 10_000);
    fetchMock.mockResolvedValueOnce(okResponse());
    await reg.refresh("ada");
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});

describe('accountsService "changed"', () => {
  it("clears an auth backoff and refreshes immediately, defeating the 5s coalesce", async () => {
    // The lastAttemptAt reset is the load-bearing part: without it the
    // follow-up refresh is swallowed by the coalesce window and the tile stays
    // on LOG IN for another five seconds after a successful re-login.
    const reg = new QuotaRegistry();
    reg.start();

    fetchMock.mockResolvedValueOnce(errResponse(401));
    await reg.refresh("ada");
    expect(fetchMock).toHaveBeenCalledTimes(1);

    fetchMock.mockResolvedValueOnce(okResponse());
    accountsMock.emit("changed");
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
  });

  it("does not clear a rate backoff", async () => {
    const reg = new QuotaRegistry();
    reg.start();

    fetchMock.mockResolvedValueOnce(errResponse(429, { "retry-after": "60" }));
    await reg.refresh("ada");

    accountsMock.emit("changed");
    await new Promise((r) => setTimeout(r, 10));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('accountsService "swapped"', () => {
  it("refreshes the swapped-to account without waiting out the coalesce window", async () => {
    const reg = new QuotaRegistry();
    reg.start();

    fetchMock.mockResolvedValueOnce(okResponse());
    await reg.refresh("ada");
    expect(fetchMock).toHaveBeenCalledTimes(1);

    fetchMock.mockResolvedValueOnce(okResponse());
    accountsMock.emit("swapped", "ada");
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
  });
});

describe("non-auth, non-rate errors", () => {
  it("reports the status without arming any cooldown", async () => {
    const reg = new QuotaRegistry();
    reg.start();
    const seen = captureSnapshots(reg);

    fetchMock.mockResolvedValueOnce(errResponse(503));
    await reg.refresh("ada");

    const snap = seen.at(-1)!;
    expect(snap.error).toBe("HTTP 503");
    expect(snap.cooldownUntil).toBeNull();
    expect(snap.cooldownReason).toBeUndefined();

    // A 5xx must not park the account: the next press goes straight out.
    vi.setSystemTime(Date.now() + 10_000);
    fetchMock.mockResolvedValueOnce(okResponse());
    await reg.refresh("ada");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

// ---------------------------------------------------------------------------
// Everything below covers the surface the backoff tests above don't reach:
// lifecycle (start/stop/sync), the auto-refresh timers, and the guard clauses
// that make refresh() a no-op. Same rule as above — assert through the public
// surface, never the private per-account state.
// ---------------------------------------------------------------------------

describe("snapshotFor", () => {
  it("returns undefined until something has been fetched, then the cached snapshot", async () => {
    const reg = new QuotaRegistry();
    reg.start();
    expect(reg.snapshotFor("ada")).toBeUndefined();

    fetchMock.mockResolvedValueOnce(okResponse());
    await reg.refresh("ada");
    expect(reg.snapshotFor("ada")?.slug).toBe("ada");
  });

  it("aliases the active account to slug=null so subscribers can tell the two apart", async () => {
    const reg = new QuotaRegistry();
    reg.start();
    fetchMock.mockResolvedValueOnce(okResponse());
    await reg.refresh("ada");

    // Same underlying data, but the active alias is marked as such.
    expect(reg.snapshotFor("ada")?.slug).toBe("ada");
    expect(reg.snapshotFor(null)?.slug).toBeNull();
  });

  it("returns undefined for an unknown slug, and when no account is active", () => {
    const reg = new QuotaRegistry();
    reg.start();
    expect(reg.snapshotFor("nobody")).toBeUndefined();

    Object.defineProperty(accountsMock, "activeSlug", { configurable: true, get: () => null });
    expect(reg.snapshotFor(null)).toBeUndefined();
  });
});

describe("refresh guards", () => {
  it("does nothing when there is no account to refresh", async () => {
    const reg = new QuotaRegistry();
    reg.start();

    expect(await reg.refresh("nobody")).toBeUndefined();
    Object.defineProperty(accountsMock, "activeSlug", { configurable: true, get: () => null });
    expect(await reg.refresh()).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("coalesces a concurrent refresh into the one already in flight", async () => {
    const reg = new QuotaRegistry();
    reg.start();
    let release!: (v: unknown) => void;
    fetchMock.mockReturnValueOnce(new Promise((r) => (release = r)));

    const first = reg.refresh("ada");
    const second = reg.refresh("ada"); // lands while the first is suspended
    release(okResponse());
    await Promise.all([first, second]);

    // The point: one request, not two.
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("falls back to the active account when no slug is given", async () => {
    const reg = new QuotaRegistry();
    reg.start();
    fetchMock.mockResolvedValueOnce(okResponse());
    expect((await reg.refresh())?.slug).toBe("ada");
  });

  it("publishes the message when the token source itself throws", async () => {
    const reg = new QuotaRegistry();
    reg.start();
    const seen = captureSnapshots(reg);
    accountsMock.getAccessToken.mockResolvedValueOnce(null); // → "No stored token"

    await reg.refresh("ada");

    expect(String(seen.at(-1)!.error)).toMatch(/No stored token/);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("sync() against the account list", () => {
  it("drops accounts that are gone and picks up ones that appeared", async () => {
    const reg = new QuotaRegistry();
    reg.start();
    fetchMock.mockResolvedValueOnce(okResponse());
    await reg.refresh("ada");
    expect(reg.snapshotFor("ada")).toBeDefined();

    accountsMock.list.mockReturnValue([{ slug: "bob", addedAt: "2026-01-02T00:00:00Z" }]);
    accountsMock.emit("changed");

    // ada's cached snapshot goes with the account; bob is now refreshable.
    expect(reg.snapshotFor("ada")).toBeUndefined();
    fetchMock.mockResolvedValueOnce(okResponse());
    expect((await reg.refresh("bob"))?.slug).toBe("bob");
  });

  it("falls back to a synthetic account reading the live keychain entry", async () => {
    // Zero saved accounts but Claude Code is logged in: the tile still has
    // something to render rather than going blank.
    accountsMock.list.mockReturnValue([]);
    const reg = new QuotaRegistry();
    reg.start();

    readClaudeCredentialsMock.mockResolvedValue({ claudeAiOauth: { accessToken: "live-tok" } });
    fetchMock.mockResolvedValueOnce(okResponse());
    expect((await reg.refresh("__bootstrap__"))?.slug).toBe("__bootstrap__");
    // It read the live keychain entry, not a per-account stash.
    expect(accountsMock.getAccessToken).not.toHaveBeenCalled();
  });

  it("does not try to re-credential the synthetic account on a 401", async () => {
    accountsMock.list.mockReturnValue([]);
    const reg = new QuotaRegistry();
    reg.start();
    const seen = captureSnapshots(reg, "__bootstrap__");

    readClaudeCredentialsMock.mockResolvedValue({ claudeAiOauth: { accessToken: "live-tok" } });
    fetchMock.mockResolvedValueOnce(errResponse(401));
    await reg.refresh("__bootstrap__");

    // There is no stashed refresh_token for a slug that isn't a real account.
    expect(accountsMock.refreshTokenFor).not.toHaveBeenCalled();
    expect(String(seen.at(-1)!.error)).toMatch(/auth expired/);
  });
});

describe("auto-refresh timers", () => {
  it("clamps the cadence, fires on the interval, and skips the tick while Claude is idle", async () => {
    vi.useFakeTimers();
    const reg = new QuotaRegistry();
    reg.start();

    fetchMock.mockResolvedValue(okResponse());

    // Asked for 1s; the floor is 5min. The appear-time prime lands at once,
    // then nothing until the clamped cadence comes due.
    reg.requestAutoRefresh("key-1", 1_000);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(4 * 60_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Claude Code has gone quiet: the tick still re-arms but spends no request.
    idleMock.mockResolvedValue(true);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // And it recovers when Claude is active again, proving the re-arm happened.
    idleMock.mockResolvedValue(false);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("suspends and resumes on the remembered interval", async () => {
    vi.useFakeTimers();
    const reg = new QuotaRegistry();
    reg.start();
    fetchMock.mockResolvedValue(okResponse());
    reg.requestAutoRefresh("key-1", 5 * 60_000);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1); // the appear-time prime

    reg.suspendAuto();
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // resumeAuto takes no interval argument — the state remembers it. The
    // snapshot is 20 minutes old against a 5-minute cadence, so the resume's
    // catch-up is the second fetch; the next tick is an interval after it.
    reg.resumeAuto();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("treats a cadence of 0 as a release", async () => {
    vi.useFakeTimers();
    const reg = new QuotaRegistry();
    reg.start();
    fetchMock.mockResolvedValue(okResponse());
    reg.requestAutoRefresh("key-1", 5 * 60_000);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1); // the appear-time prime

    reg.requestAutoRefresh("key-1", 0);
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("suspend wins over a request that arrives while no UI is watching", async () => {
    vi.useFakeTimers();
    const reg = new QuotaRegistry();
    reg.start();
    fetchMock.mockResolvedValue(okResponse());

    reg.suspendAuto();
    reg.requestAutoRefresh("key-1", 5 * 60_000);
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    expect(fetchMock).not.toHaveBeenCalled();

    reg.resumeAuto();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("requestAutoRefresh", () => {
  it("fetches the moment a view appears with nothing to show, then on the cadence", async () => {
    vi.useFakeTimers();
    const reg = new QuotaRegistry();
    reg.start();
    fetchMock.mockResolvedValue(okResponse());

    // Arming a timer alone would leave a fresh process drawing "--%" for a
    // quarter of an hour — every plugin reload, every Stream Deck restart.
    reg.requestAutoRefresh("key-1", 15 * 60_000);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // A second view appearing next to a fresh snapshot has something to show,
    // so it costs nothing.
    reg.requestAutoRefresh("key-2", 15 * 60_000);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(15 * 60_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("primes past the idle gate only on a cold start", async () => {
    vi.useFakeTimers();
    const reg = new QuotaRegistry();
    reg.start();
    fetchMock.mockResolvedValue(okResponse());
    idleMock.mockResolvedValue(true);

    // Nothing on screen and Claude Code quiet: one request buys a number to
    // show the person who just plugged the deck in.
    reg.requestAutoRefresh("key-1", 5 * 60_000);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // With something on screen, the gate is back in force — a stale snapshot on
    // an idle machine is not worth a request.
    reg.releaseAutoRefresh("key-1");
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    reg.requestAutoRefresh("key-1", 5 * 60_000);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("polls the active account, and stops when the last consumer releases", async () => {
    vi.useFakeTimers();
    const reg = new QuotaRegistry();
    reg.start();
    fetchMock.mockResolvedValue(okResponse());

    reg.requestAutoRefresh("key-1", 5 * 60_000); // the appear-time prime
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    reg.releaseAutoRefresh("key-1");
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Releasing an id that never asked is a no-op, not a reset.
    reg.releaseAutoRefresh("never-asked");
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("keeps polling the keys still on screen when the deck comes back without replaying willAppear", async () => {
    vi.useFakeTimers();
    const reg = new QuotaRegistry();
    reg.start();
    fetchMock.mockResolvedValue(okResponse());

    reg.requestAutoRefresh("key-1", 15 * 60_000); // the appear-time prime
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // The deck goes away — asleep with the Mac, or unplugged. Stream Deck sends
    // no willDisappear, and when it comes back it sends no willAppear either:
    // as far as the SDK is concerned those keys never left the screen.
    reg.suspendAuto();
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Back an hour later, with nobody asking again: a fresh number within the
    // catch-up delay, and the polling carries on after it.
    reg.resumeAuto();
    await vi.advanceTimersByTimeAsync(CATCHUP_DELAY_MS);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(15 * 60_000);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("spends one catch-up, not two, when the keys do re-appear on reconnect", async () => {
    vi.useFakeTimers();
    const reg = new QuotaRegistry();
    reg.start();
    fetchMock.mockResolvedValue(okResponse());

    reg.requestAutoRefresh("key-1", 15 * 60_000); // the appear-time prime
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    reg.suspendAuto();
    await vi.advanceTimersByTimeAsync(60 * 60_000);

    // Should a reconnect replay willAppear after all, in either order around
    // resume, the key asks for the cadence already on file and the resume's
    // catch-up is the only fetch.
    reg.requestAutoRefresh("key-1", 15 * 60_000);
    reg.resumeAuto();
    reg.requestAutoRefresh("key-1", 15 * 60_000);
    await vi.advanceTimersByTimeAsync(CATCHUP_DELAY_MS);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("collapses a wake and a reconnect into one catch-up", async () => {
    vi.useFakeTimers();
    const reg = new QuotaRegistry();
    reg.start();
    fetchMock.mockResolvedValue(okResponse());

    reg.requestAutoRefresh("key-1", 15 * 60_000);
    await vi.advanceTimersByTimeAsync(0);
    reg.suspendAuto();
    await vi.advanceTimersByTimeAsync(60 * 60_000);

    // A laptop waking is usually also the deck reconnecting, and Stream Deck
    // does not promise which event lands first.
    reg.resumeAuto();
    reg.markAwake();
    await vi.advanceTimersByTimeAsync(CATCHUP_DELAY_MS);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("collapses a wake and a reconnect into one catch-up when the wake lands first", async () => {
    vi.useFakeTimers();
    const reg = new QuotaRegistry();
    reg.start();
    fetchMock.mockResolvedValue(okResponse());

    reg.requestAutoRefresh("key-1", 15 * 60_000);
    await vi.advanceTimersByTimeAsync(0);
    reg.suspendAuto();
    await vi.advanceTimersByTimeAsync(60 * 60_000);

    // Woken with the deck still away: nothing to show it on, so nothing fetched.
    reg.markAwake();
    await vi.advanceTimersByTimeAsync(CATCHUP_DELAY_MS);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    reg.resumeAuto();
    await vi.advanceTimersByTimeAsync(CATCHUP_DELAY_MS);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("runs the tightest cadence asked for, and one view opting out cannot silence another", async () => {
    vi.useFakeTimers();
    const reg = new QuotaRegistry();
    reg.start();
    fetchMock.mockResolvedValue(okResponse());

    reg.requestAutoRefresh("key-1", 30 * 60_000);
    reg.requestAutoRefresh("key-2", 5 * 60_000);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1); // one prime for both keys
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(fetchMock).toHaveBeenCalledTimes(2); // key-2's cadence, not key-1's

    // key-2's user unticks auto-refresh. key-1 still wants 30min, so polling
    // continues on key-1's cadence rather than stopping.
    reg.releaseAutoRefresh("key-2");
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(25 * 60_000);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("re-points at the new account on a swap instead of polling the one you left", async () => {
    vi.useFakeTimers();
    const reg = new QuotaRegistry();
    accountsMock.list = vi.fn(() => [
      { slug: "ada", addedAt: "2026-01-01T00:00:00Z" },
      { slug: "bob", addedAt: "2026-02-01T00:00:00Z" },
    ]);
    reg.start();
    fetchMock.mockResolvedValue(okResponse());
    reg.requestAutoRefresh("menubar", 5 * 60_000);

    const swapped: string[] = [];
    reg.on("snapshot:ada", () => swapped.push("ada"));
    reg.on("snapshot:bob", () => swapped.push("bob"));

    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(new Set(swapped)).toEqual(new Set(["ada"]));

    Object.defineProperty(accountsMock, "activeSlug", { configurable: true, get: () => "bob" });
    accountsMock.emit("swapped", "bob");
    await vi.advanceTimersByTimeAsync(0);
    swapped.length = 0;

    // Every later tick belongs to bob; ada's timer is stood down, not left running.
    await vi.advanceTimersByTimeAsync(15 * 60_000);
    expect(swapped).toContain("bob");
    expect(swapped).not.toContain("ada");
  });

  it("does not push the next tick out every time the registry changes", async () => {
    vi.useFakeTimers();
    const reg = new QuotaRegistry();
    reg.start();
    fetchMock.mockResolvedValue(okResponse());
    reg.requestAutoRefresh("menubar", 5 * 60_000);

    // A host that re-reads accounts.json often (this one does it on every menu
    // open) emits "changed" often. Re-arming on each one would mean the timer
    // never reaches its interval and nothing ever polls — and would re-prime
    // every time on top.
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1); // the prime, and only that
    for (let i = 0; i < 4; i++) {
      await vi.advanceTimersByTimeAsync(60_000);
      accountsMock.emit("changed");
    }
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("arms a newly adopted account, which did not exist when the request came in", async () => {
    vi.useFakeTimers();
    const reg = new QuotaRegistry();
    accountsMock.list = vi.fn(() => []);
    Object.defineProperty(accountsMock, "activeSlug", { configurable: true, get: () => null });
    reg.start();
    fetchMock.mockResolvedValue(okResponse());

    // Nothing to poll yet — the registry is empty and nobody is logged in.
    reg.requestAutoRefresh("menubar", 5 * 60_000);
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    expect(fetchMock).not.toHaveBeenCalled();

    accountsMock.list = vi.fn(() => [{ slug: "ada", addedAt: "2026-01-01T00:00:00Z" }]);
    Object.defineProperty(accountsMock, "activeSlug", { configurable: true, get: () => "ada" });
    accountsMock.emit("changed");

    // Adopting an account is as much a cold start as launching was.
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("treats a cadence of 0 as a release", async () => {
    vi.useFakeTimers();
    const reg = new QuotaRegistry();
    reg.start();
    fetchMock.mockResolvedValue(okResponse());

    reg.requestAutoRefresh("key-1", 5 * 60_000);
    reg.requestAutoRefresh("key-1", 0);
    // The appear-time prime has already gone out; what a release has to stop is
    // every tick after it.
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("honours a request that arrived before start(), once the accounts exist", async () => {
    vi.useFakeTimers();
    const reg = new QuotaRegistry();
    fetchMock.mockResolvedValue(okResponse());

    // Real ordering in the Stream Deck host: a key's onWillAppear can land
    // before the accounts service has finished resolving, so there is an active
    // slug with no per-account state behind it yet.
    reg.requestAutoRefresh("key-1", 5 * 60_000);
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    expect(fetchMock).not.toHaveBeenCalled();

    reg.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("stands the poller down when the account it was polling is removed", async () => {
    vi.useFakeTimers();
    const reg = new QuotaRegistry();
    reg.start();
    fetchMock.mockResolvedValue(okResponse());
    reg.requestAutoRefresh("menubar", 5 * 60_000);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(fetchMock).toHaveBeenCalledTimes(2); // prime + one tick

    accountsMock.list = vi.fn(() => []);
    Object.defineProperty(accountsMock, "activeSlug", { configurable: true, get: () => null });
    accountsMock.emit("changed");

    await vi.advanceTimersByTimeAsync(30 * 60_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("stop() clears the timers and forgets every account", async () => {
    vi.useFakeTimers();
    const reg = new QuotaRegistry();
    reg.start();
    fetchMock.mockResolvedValue(okResponse());
    reg.requestAutoRefresh("key-1", 5 * 60_000);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1); // the appear-time prime

    reg.stop();
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(reg.snapshotFor("ada")).toBeUndefined();
  });
});

describe("markAwake", () => {
  it("clears the coalesce window without fetching anything", async () => {
    const reg = new QuotaRegistry();
    reg.start();
    fetchMock.mockResolvedValue(okResponse());
    await reg.refresh("ada");
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Inside the 5s floor: suppressed.
    await reg.refresh("ada");
    expect(fetchMock).toHaveBeenCalledTimes(1);

    reg.markAwake();
    expect(fetchMock).toHaveBeenCalledTimes(1); // markAwake itself fetches nothing

    await reg.refresh("ada");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("catches up after a sleep long enough to outlast the poll interval", async () => {
    vi.useFakeTimers();
    const reg = new QuotaRegistry();
    reg.start();
    fetchMock.mockResolvedValue(okResponse());
    reg.requestAutoRefresh("menubar", 15 * 60_000);
    await vi.advanceTimersByTimeAsync(0); // the appear-time prime lands
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // The machine slept for an hour. Timers do not advance while it sleeps, so
    // the 15-minute tick has NOT come due — only the clock moved.
    vi.setSystemTime(new Date(Date.now() + 60 * 60_000));
    reg.markAwake();
    expect(fetchMock).toHaveBeenCalledTimes(1); // nothing fires at resume+0

    await vi.advanceTimersByTimeAsync(5_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // And the periodic timer restarts from the catch-up, not from before sleep.
    await vi.advanceTimersByTimeAsync(15 * 60_000);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("spends no request on a short sleep, or when nothing is polling", async () => {
    vi.useFakeTimers();
    const reg = new QuotaRegistry();
    reg.start();
    fetchMock.mockResolvedValue(okResponse());
    reg.requestAutoRefresh("menubar", 15 * 60_000);
    await vi.advanceTimersByTimeAsync(0); // the appear-time prime lands

    // A lid closed for two minutes: the snapshot is still fresher than the
    // cadence, so waking it up is not a reason to fetch.
    vi.setSystemTime(new Date(Date.now() + 2 * 60_000));
    reg.markAwake();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // With auto-refresh off entirely, wake keeps the old contract: it clears the
    // coalesce window and nothing else.
    reg.releaseAutoRefresh("menubar");
    vi.setSystemTime(new Date(Date.now() + 60 * 60_000));
    reg.markAwake();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("keeps one pending catch-up across repeated wakes, and drops it on suspend", async () => {
    vi.useFakeTimers();
    const reg = new QuotaRegistry();
    reg.start();
    fetchMock.mockResolvedValue(okResponse());
    reg.requestAutoRefresh("menubar", 15 * 60_000);
    await vi.advanceTimersByTimeAsync(0); // the appear-time prime lands

    // Two resume events in quick succession (macOS emits one per wake reason)
    // must not queue two fetches.
    vi.setSystemTime(new Date(Date.now() + 60 * 60_000));
    reg.markAwake();
    reg.markAwake();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Waking to a machine with no UI watching: the catch-up is cancelled with
    // the rest of the polling rather than firing into a suspended registry.
    vi.setSystemTime(new Date(Date.now() + 60 * 60_000));
    reg.markAwake();
    reg.suspendAuto();
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("adds no catch-up on top of a request already in flight", async () => {
    vi.useFakeTimers();
    const reg = new QuotaRegistry();
    reg.start();
    let answer!: (res: unknown) => void;
    fetchMock.mockReturnValue(new Promise((resolve) => (answer = resolve)));

    reg.requestAutoRefresh("menubar", 15 * 60_000);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1); // the prime, still unanswered

    // Waking mid-request: there is no snapshot yet, which is the staleness
    // test's most eager branch, and markAwake clears the 5s floor that would
    // otherwise absorb this. The request on its way *is* the catch-up.
    reg.markAwake();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    answer(okResponse());
    await vi.advanceTimersByTimeAsync(0);
    expect(reg.snapshotFor("ada")?.fiveHour?.utilization).toBe(0.25);
  });

  it("skips the catch-up while Claude Code is idle", async () => {
    vi.useFakeTimers();
    const reg = new QuotaRegistry();
    reg.start();
    fetchMock.mockResolvedValue(okResponse());
    reg.requestAutoRefresh("menubar", 15 * 60_000);
    await vi.advanceTimersByTimeAsync(0); // the appear-time prime lands

    idleMock.mockResolvedValue(true);
    vi.setSystemTime(new Date(Date.now() + 60 * 60_000));
    reg.markAwake();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("several accounts at once", () => {
  /** ada (active) and bob in main; cleo the active account of the group "work". */
  function threeAccounts() {
    const rows = [
      { slug: "ada", group: "main" },
      { slug: "bob", group: "main" },
      { slug: "cleo", group: "work" },
    ];
    accountsMock.list = vi.fn((group?: string) => rows.filter((r) => group == null || r.group === group));
    accountsMock.activeSlugIn = vi.fn((group: string) => (group === "work" ? "cleo" : "ada"));
    accountsMock.isActive = vi.fn((slug: string) => slug !== "bob");
    accountsMock.getAccessToken = vi.fn(async (slug: string) => `tok-${slug}`);
    fetchMock.mockImplementation(async () => okResponse());
    const reg = new QuotaRegistry();
    reg.start();
    return reg;
  }

  /** Whose usage was asked for since the last call, in order. */
  function asked(): string[] {
    const slugs = fetchMock.mock.calls.map(([, init]) => init.headers.Authorization.replace("Bearer tok-", ""));
    fetchMock.mockClear();
    return slugs;
  }

  const MIN = 60_000;

  it.each([
    ["active", ["ada"]],
    ["all", ["ada", "bob", "cleo"]],
    [{ slug: "bob" }, ["bob"]],
    [{ activeIn: "work" }, ["cleo"]],
    [{ slugs: ["ada", "bob"] }, ["ada", "bob"]],
  ] as const)("polls what %j covers, and nothing else", async (target, slugs) => {
    vi.useFakeTimers();
    const reg = threeAccounts();
    reg.requestAutoRefresh("view", 15 * MIN, target);
    await vi.advanceTimersByTimeAsync(0);
    expect(asked()).toEqual(slugs);
    // The extra seconds are the spacing between accounts.
    await vi.advanceTimersByTimeAsync(15 * MIN + 10_000);
    expect(asked()).toEqual(slugs);
    reg.releaseAutoRefresh("view");
    await vi.advanceTimersByTimeAsync(60 * MIN);
    expect(asked()).toEqual([]);
  });

  it("spaces the accounts out instead of asking for all of them at once", async () => {
    vi.useFakeTimers();
    const reg = threeAccounts();
    reg.requestAutoRefresh("view", 15 * MIN, "all");
    await vi.advanceTimersByTimeAsync(0);
    asked();
    await vi.advanceTimersByTimeAsync(15 * MIN);
    expect(asked()).toEqual(["ada"]);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(asked()).toEqual(["bob"]);
  });

  it("gives each account the tightest cadence of the views that cover it", async () => {
    vi.useFakeTimers();
    const reg = threeAccounts();
    reg.requestAutoRefresh("overview", 30 * MIN, "all");
    reg.requestAutoRefresh("bob-key", 10 * MIN, { slug: "bob" });
    await vi.advanceTimersByTimeAsync(0);
    asked();
    await vi.advanceTimersByTimeAsync(25 * MIN);
    expect(asked()).toEqual(["bob", "bob"]);
    // Withdrawing the tight one puts bob back on the overview's, not to sleep.
    reg.releaseAutoRefresh("bob-key");
    await vi.advanceTimersByTimeAsync(31 * MIN);
    expect(asked().filter((s) => s === "bob").length).toBeGreaterThan(0);
  });

  it("follows a group's own swaps", async () => {
    vi.useFakeTimers();
    const reg = threeAccounts();
    reg.requestAutoRefresh("work-key", 15 * MIN, { activeIn: "work" });
    await vi.advanceTimersByTimeAsync(0);
    accountsMock.activeSlugIn = vi.fn(() => "bob");
    accountsMock.emit("swapped", "bob");
    await vi.advanceTimersByTimeAsync(0);
    asked();
    await vi.advanceTimersByTimeAsync(15 * MIN + 10_000);
    expect(asked()).toEqual(["bob"]);
  });

  describe("refreshAll", () => {
    it("always asks for the accounts in use, and spares the others while they are fresh", async () => {
      vi.useFakeTimers();
      const reg = threeAccounts();
      expect(reg.hasStale(MIN)).toBe(true);
      await reg.refreshAll();
      expect(asked()).toEqual(["ada", "bob", "cleo"]);
      expect(reg.hasStale(MIN)).toBe(false);
      await vi.advanceTimersByTimeAsync(10_000);
      await reg.refreshAll();
      expect(asked()).toEqual(["ada", "cleo"]);
      await vi.advanceTimersByTimeAsync(MIN);
      expect(reg.hasStale(MIN)).toBe(true);
      await reg.refreshAll();
      expect(asked()).toEqual(["ada", "bob", "cleo"]);
    });

    it("tries an account again straight away when its last answer was an error", async () => {
      vi.useFakeTimers();
      const reg = threeAccounts();
      fetchMock.mockImplementation(async () => errResponse(500));
      await reg.refreshAll();
      asked();
      await vi.advanceTimersByTimeAsync(10_000);
      await reg.refreshAll();
      expect(asked()).toContain("bob");
    });
  });

  it("does not send a signed-out account back to Anthropic on every swap", async () => {
    vi.useFakeTimers();
    const reg = threeAccounts();
    fetchMock.mockImplementation(async () => errResponse(401));
    await reg.refresh("bob");
    asked();
    accountsMock.emit("changed");
    await vi.advanceTimersByTimeAsync(0);
    expect(asked()).toEqual([]);
    // A different credential on file is what ends it.
    accountsMock.getAccessToken = vi.fn(async (slug: string) => `tok-${slug}2`);
    fetchMock.mockImplementation(async () => okResponse());
    accountsMock.emit("changed");
    await vi.advanceTimersByTimeAsync(0);
    expect(asked()).toEqual(["bob2"]);
    expect(reg.snapshotFor("bob")?.error).toBeUndefined();
  });
});
