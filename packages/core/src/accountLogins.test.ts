import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Whose login ends up where: a real registry in a temp home, and a keychain that
// remembers what is written to it. What matters here is which entry holds whose
// login *afterwards*, and a mock that only counts calls can't be asked that.

const { home, keychain } = vi.hoisted(() => ({
  home: { current: "" },
  keychain: new Map<string, string>(),
}));

vi.mock("./platform.js", () => ({ isMac: true, isWindows: false }));
vi.mock("./paths.js", () => ({
  get accountsRegistryJson() {
    return `${home.current}/accounts.json`;
  },
  claudeCredentialsJson: "unused",
}));
vi.mock("./credentialStore.js", () => ({
  credentialStore: {
    read: async (service: string) => {
      const found = keychain.get(service);
      if (found == null) throw new Error("not found");
      return found;
    },
    write: async (service: string, _account: string, value: string) => void keychain.set(service, value),
  },
}));

const { AccountsService } = await import("./accounts.js");
const { writeJsonAtomic } = await import("./atomicJson.js");

const FUTURE = Date.now() + 3_600_000;
const MAIN = "Claude Code-credentials";

type Blob = { claudeAiOauth: Record<string, unknown>; mcpOAuth?: unknown };
const login = (token: string, expiresAt = FUTURE): Blob => ({
  claudeAiOauth: { accessToken: token, refreshToken: `${token}-r`, expiresAt, subscriptionType: "max" },
});
const put = (service: string, blob: Blob) => keychain.set(service, JSON.stringify(blob));
const stash = (slug: string, blob: Blob) => put(`siestadeck-token-${slug}`, blob);
const blobIn = (service: string): Blob | null => {
  const raw = keychain.get(service);
  return raw ? (JSON.parse(raw) as Blob) : null;
};
const tokenIn = (service: string) => blobIn(service)?.claudeAiOauth.accessToken ?? null;

const account = (slug: string, day: number) => ({
  slug,
  displayName: slug,
  email: `${slug}@example.com`,
  tier: "max",
  rateLimitTier: "default",
  color: "#000000",
  addedAt: `2026-01-0${day}T00:00:00Z`,
  lastUsedAt: "2026-01-01T00:00:00Z",
});

type Doc = {
  accounts: ReturnType<typeof account>[];
  activeSlug: string | null;
};

async function started(doc: Doc) {
  await writeJsonAtomic(`${home.current}/accounts.json`, doc);
  const svc = new AccountsService();
  await svc.start();
  return svc;
}

/** Three accounts, each stashed; `ada` signed in. */
async function threeAccounts() {
  for (const slug of ["ada", "bob", "cleo"]) stash(slug, login(`${slug}-1`));
  put(MAIN, login("ada-1"));
  return started({
    accounts: [account("ada", 1), account("bob", 2), account("cleo", 3)],
    activeSlug: "ada",
  });
}

beforeEach(async () => {
  home.current = await fs.mkdtemp(path.join(os.tmpdir(), "siesta-logins-"));
  keychain.clear();
  // /profile. Tokens are named `<slug>-…`, so a token says whose it is.
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init: { headers: { Authorization: string } }) => {
      const slug = init.headers.Authorization.replace("Bearer ", "").split("-")[0];
      return { ok: true, status: 200, json: async () => ({ account: { email: `${slug}@example.com` } }) };
    }),
  );
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await fs.rm(home.current, { recursive: true, force: true });
});

describe("the command that signs in", () => {
  it("prefills the account's address, unless it could mean something to a shell", async () => {
    const odd = { ...account("eve", 2), email: "eve@x.com; rm -rf ~" };
    const svc = await started({ accounts: [account("ada", 1), odd], activeSlug: "ada" });
    expect(svc.loginCommand("ada")).toBe("claude auth login --email ada@example.com");
    expect(svc.loginCommand("eve")).toBe("claude auth login");
    expect(svc.loginCommand()).toBe("claude auth login");
    expect(svc.isActive("ada") && !svc.isActive("eve")).toBe(true);
  });
});

describe("logins that are not in use", () => {
  it("saves the outgoing login when Claude Code had renewed it", async () => {
    const svc = await threeAccounts();
    put(MAIN, login("ada-2", FUTURE + 1000));
    await svc.swap("bob");
    expect(tokenIn("siestadeck-token-ada")).toBe("ada-2");
    expect(tokenIn(MAIN)).toBe("bob-1");
  });

  it("keeps the MCP sign-ins made on this machine, whoever is signed in", async () => {
    const svc = await threeAccounts();
    put(MAIN, { ...login("ada-1"), mcpOAuth: { figma: "secret" } });
    await svc.swap("bob");
    expect(tokenIn(MAIN)).toBe("bob-1");
    expect(blobIn(MAIN)?.mcpOAuth).toEqual({ figma: "secret" });
  });

  it("does not file a stranger's login under the outgoing account", async () => {
    const svc = await threeAccounts();
    put(MAIN, login("zoe-1", FUTURE + 1000));
    await svc.swap("bob");
    expect(tokenIn("siestadeck-token-ada")).toBe("ada-1");
  });

  it("uses the renewed login of an account someone signed in to by hand", async () => {
    const svc = await threeAccounts();
    put(MAIN, login("bob-2", FUTURE + 1000));
    expect(await svc.refreshTokenFor("bob")).toBe(true);
    expect(await svc.getAccessToken("bob")).toBe("bob-2");
  });

  /** Anthropic refuses the refresh token, as it does one already redeemed. */
  function refusesRefresh(meanwhile: () => void) {
    const profile = globalThis.fetch as unknown as (url: string, init: unknown) => Promise<unknown>;
    vi.stubGlobal("fetch", async (url: string, init: unknown) => {
      if (!String(url).includes("/oauth/token")) return profile(url, init);
      setTimeout(meanwhile, 50);
      return { ok: false, status: 400, json: async () => ({}) };
    });
  }

  it("does not call a login lost when the other app has just renewed it", async () => {
    const svc = await threeAccounts();
    refusesRefresh(() => stash("bob", login("bob-2")));
    expect(await svc.refreshTokenFor("bob")).toBe(true);
    expect(await svc.getAccessToken("bob")).toBe("bob-2");
  });

  it("does call it lost when nobody renewed it", async () => {
    const svc = await threeAccounts();
    refusesRefresh(() => {});
    expect(await svc.refreshTokenFor("bob")).toBe(false);
  });
});
