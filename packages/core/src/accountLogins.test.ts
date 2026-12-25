import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Account groups end to end: real registry, real config directories in a temp
// home, and a keychain that remembers what is written to it. What matters here
// is which entry holds whose login *afterwards*, and a mock that only counts
// calls can't be asked that.

const { home, keychain } = vi.hoisted(() => ({
  home: { current: "" },
  keychain: new Map<string, string>(),
}));

vi.mock("./platform.js", () => ({ isMac: true, isWindows: false }));
vi.mock("./paths.js", () => ({
  get accountsRegistryJson() {
    return `${home.current}/accounts.json`;
  },
  get claudeHome() {
    return `${home.current}/.claude`;
  },
  get claudeStateJson() {
    return `${home.current}/.claude.json`;
  },
  get projectsDir() {
    return `${home.current}/.claude/projects`;
  },
  claudeCredentialsJson: "unused",
  groupConfigDir: (id: string) => `${home.current}/.claude-${id}`,
  groupCommandPath: (id: string) => `${home.current}/bin/claude-${id}`,
}));
vi.mock("./credentialStore.js", () => ({
  credentialStore: {
    read: async (service: string) => {
      const found = keychain.get(service);
      if (found == null) throw new Error("not found");
      return found;
    },
    write: async (service: string, _account: string, value: string) => void keychain.set(service, value),
    remove: async (service: string) => void keychain.delete(service),
  },
}));
const { spawnMock } = vi.hoisted(() => ({ spawnMock: vi.fn() }));
vi.mock("node:child_process", () => ({ spawn: spawnMock }));

const { AccountsService } = await import("./accounts.js");
const { allProjectsDirs } = await import("./claudeDirs.js");
const { writeJsonAtomic, readJsonOr } = await import("./atomicJson.js");

const FUTURE = Date.now() + 3_600_000;
const MAIN = "Claude Code-credentials";
const liveEntry = (id: string) =>
  `${MAIN}-${createHash("sha256").update(`${home.current}/.claude-${id}`).digest("hex").slice(0, 8)}`;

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

const account = (slug: string, day: number, group?: string) => ({
  slug,
  displayName: slug,
  email: `${slug}@example.com`,
  tier: "max",
  rateLimitTier: "default",
  color: "#000000",
  addedAt: `2026-01-0${day}T00:00:00Z`,
  lastUsedAt: "2026-01-01T00:00:00Z",
  ...(group ? { group } : {}),
});

type Doc = {
  accounts: ReturnType<typeof account>[];
  activeSlug: string | null;
  groups?: { id: string; name: string; configDir: string; activeSlug: string | null }[];
};
const onDisk = () => readJsonOr<Doc>(`${home.current}/accounts.json`, { accounts: [], activeSlug: null });

/** Whose token is whose, as /profile would say. Tokens are named `<slug>-…`. */
let online = true;

async function started(doc: Doc) {
  await writeJsonAtomic(`${home.current}/accounts.json`, doc);
  const svc = new AccountsService();
  await svc.start();
  return svc;
}

/** Three accounts in main, each stashed; `ada` signed in. */
async function threeInMain() {
  for (const slug of ["ada", "bob", "cleo"]) stash(slug, login(`${slug}-1`));
  put(MAIN, login("ada-1"));
  return started({
    accounts: [account("ada", 1), account("bob", 2), account("cleo", 3)],
    activeSlug: "ada",
  });
}

beforeEach(async () => {
  home.current = await fs.mkdtemp(path.join(os.tmpdir(), "siesta-groups-"));
  keychain.clear();
  online = true;
  // Stands in for `claude auth status`: looks where Claude Code would look.
  spawnMock.mockImplementation((_cmd: string, _args: string[], opts: { env: { CLAUDE_CONFIG_DIR: string } }) => {
    const hash = createHash("sha256").update(opts.env.CLAUDE_CONFIG_DIR).digest("hex").slice(0, 8);
    const proc = Object.assign(new EventEmitter(), { stdout: new EventEmitter() });
    queueMicrotask(() => {
      proc.stdout.emit("data", JSON.stringify({ loggedIn: keychain.has(`${MAIN}-${hash}`) }));
      proc.emit("close", 0);
    });
    return proc;
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init: { headers: { Authorization: string } }) => {
      if (!online) throw new Error("offline");
      const slug = init.headers.Authorization.replace("Bearer ", "").split("-")[0];
      return { ok: true, status: 200, json: async () => ({ account: { email: `${slug}@example.com` } }) };
    }),
  );
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await fs.rm(home.current, { recursive: true, force: true });
});

// Symlinks need a privilege on Windows, where groups can't be created anyway.
const onUnix = describe.skipIf(process.platform === "win32");

onUnix("creating a group", () => {
  beforeEach(async () => {
    const main = `${home.current}/.claude`;
    await fs.mkdir(`${main}/skills`, { recursive: true });
    await fs.mkdir(`${main}/projects`, { recursive: true });
    await fs.writeFile(`${main}/settings.json`, '{"model":"opus"}');
    await fs.writeFile(`${main}/CLAUDE.md`, "be nice");
    await fs.writeFile(
      `${home.current}/.claude.json`,
      JSON.stringify({ mcpServers: { figma: { url: "x" } }, oauthAccount: { emailAddress: "a" }, projects: { "/x": {} } }),
    );
  });

  it("shares settings and skills by link, and keeps sessions apart", async () => {
    const svc = await started({ accounts: [], activeSlug: null });
    await svc.createGroup("Trabajo");
    const dir = `${home.current}/.claude-trabajo`;
    expect(await fs.readlink(`${dir}/settings.json`)).toBe(`${home.current}/.claude/settings.json`);
    expect(await fs.readlink(`${dir}/skills`)).toBe(`${home.current}/.claude/skills`);
    expect(await fs.readdir(dir)).not.toContain("projects");
    expect(await fs.readFile(`${dir}/CLAUDE.md`, "utf8")).toContain("@~/.claude/CLAUDE.md");
    expect(allProjectsDirs()).toContain(`${dir}/projects`);
  });

  it("copies the MCP servers but neither the identity nor the project history", async () => {
    const svc = await started({ accounts: [], activeSlug: null });
    await svc.createGroup("Trabajo");
    const file = `${home.current}/.claude-trabajo/.claude.json`;
    const state = JSON.parse(await fs.readFile(file, "utf8"));
    expect(state).toEqual({ hasCompletedOnboarding: true, mcpServers: { figma: { url: "x" } } });
    // An MCP server's settings can hold an API key.
    expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
  });

  it("shares nothing when asked not to", async () => {
    const svc = await started({ accounts: [], activeSlug: null });
    await svc.createGroup("Cliente", { share: false });
    const dir = `${home.current}/.claude-cliente`;
    // The one file there says the welcome screens have been seen, and no more.
    expect(await fs.readdir(dir)).toEqual([".claude.json"]);
    expect(JSON.parse(await fs.readFile(`${dir}/.claude.json`, "utf8"))).toEqual({ hasCompletedOnboarding: true });
  });

  it("won't call a group separate when its old folder still shares", async () => {
    const svc = await started({ accounts: [], activeSlug: null });
    await svc.createGroup("Trabajo");
    await svc.removeGroup("trabajo");
    await expect(svc.createGroup("Trabajo", { share: false })).rejects.toThrow(/earlier group/);
    expect(svc.groups()).toHaveLength(1);

    // One that never shared is taken back, history and all.
    await svc.createGroup("Cliente", { share: false });
    await fs.writeFile(`${home.current}/.claude-cliente/history.jsonl`, "{}");
    await svc.removeGroup("cliente");
    await svc.createGroup("Cliente", { share: false });
    expect(await fs.readdir(`${home.current}/.claude-cliente`)).toContain("history.jsonl");
  });

  it("writes a command that exports exactly the directory the keychain entry is named after", async () => {
    const svc = await started({ accounts: [], activeSlug: null });
    const { command } = await svc.createGroup("Trabajo");
    expect(command).toBe(`${home.current}/bin/claude-trabajo`);
    const script = await fs.readFile(command!, "utf8");
    expect(script).toContain(`export CLAUDE_CONFIG_DIR='${home.current}/.claude-trabajo'`);
    expect(script).toContain('exec claude "$@"');
    expect((await fs.stat(command!)).mode & 0o100).toBeTruthy();
  });

  it("never replaces a command, or a config file, it did not write", async () => {
    await fs.mkdir(`${home.current}/bin`, { recursive: true });
    await fs.writeFile(`${home.current}/bin/claude-work`, "mine");
    await fs.mkdir(`${home.current}/.claude-work`, { recursive: true });
    await fs.writeFile(`${home.current}/.claude-work/settings.json`, "{}");
    const svc = await started({ accounts: [], activeSlug: null });
    expect((await svc.createGroup("work")).command).toBeNull();
    expect(await fs.readFile(`${home.current}/bin/claude-work`, "utf8")).toBe("mine");
    expect(await fs.readFile(`${home.current}/.claude-work/settings.json`, "utf8")).toBe("{}");
    await svc.removeGroup("work");
    expect(await fs.readFile(`${home.current}/bin/claude-work`, "utf8")).toBe("mine");
  });

  it("refuses a name that is taken, reserved, or says nothing", async () => {
    const svc = await started({ accounts: [], activeSlug: null });
    await svc.createGroup("Work");
    await expect(svc.createGroup("work")).rejects.toThrow(/already/);
    await expect(svc.createGroup("Main")).rejects.toThrow(/already/);
    await expect(svc.createGroup("  !! ")).rejects.toThrow(/letter or digit/);
  });
});

onUnix("moving accounts between groups", () => {
  it("signs the group in, and main on to its next account", async () => {
    const svc = await threeInMain();
    await svc.createGroup("work");
    const { visible } = await svc.moveAccount("ada", "work");

    expect(visible).not.toBe(false); // null where there is no `claude` to ask, as in CI
    expect(tokenIn(liveEntry("work"))).toBe("ada-1");
    expect(tokenIn(MAIN)).toBe("bob-1");
    expect(svc.activeSlug).toBe("bob");
    expect(svc.activeSlugIn("work")).toBe("ada");
    expect(svc.list("main").map((a) => a.slug)).toEqual(["bob", "cleo"]);
    expect(svc.list("work").map((a) => a.slug)).toEqual(["ada"]);
  });

  it("carries over a login Claude Code had renewed since it was stashed", async () => {
    const svc = await threeInMain();
    await svc.createGroup("work");
    put(MAIN, login("ada-2", FUTURE + 1000));
    await svc.moveAccount("ada", "work");
    expect(tokenIn(liveEntry("work"))).toBe("ada-2");
  });

  it("does not leave main using a login that has moved, even one it was not showing", async () => {
    // An old terminal still open on cleo renewed its token and wrote it back
    // into main's entry after main had been switched to ada.
    const svc = await threeInMain();
    await svc.createGroup("work");
    put(MAIN, login("cleo-2", FUTURE + 1000));
    await svc.moveAccount("cleo", "work");
    expect(tokenIn(liveEntry("work"))).toBe("cleo-2");
    expect(tokenIn(MAIN)).toBe("ada-1");
    expect(svc.activeSlug).toBe("ada");
  });

  it("changes nothing when it can't tell whose login it would be replacing", async () => {
    const svc = await threeInMain();
    await svc.createGroup("work");
    put(MAIN, login("ada-2", FUTURE + 1000));
    online = false;
    await expect(svc.moveAccount("ada", "work")).rejects.toThrow(/online/);
    expect(tokenIn(MAIN)).toBe("ada-2");
    expect(svc.list("work")).toEqual([]);
  });

  it("leaves MCP sign-ins with the directory they were made in", async () => {
    const svc = await threeInMain();
    await svc.createGroup("work");
    put(MAIN, { ...login("ada-1"), mcpOAuth: { figma: "secret" } });
    stash("ada", { ...login("ada-1"), mcpOAuth: { figma: "secret" } });
    await svc.moveAccount("ada", "work");
    expect(blobIn(liveEntry("work"))?.mcpOAuth).toBeUndefined();
    expect(blobIn(MAIN)?.mcpOAuth).toEqual({ figma: "secret" });
  });

  it("joins without signing in when the group already has an account in use", async () => {
    const svc = await threeInMain();
    await svc.createGroup("work");
    await svc.moveAccount("ada", "work");
    expect(await svc.moveAccount("cleo", "work")).toEqual({ visible: null });
    expect(svc.activeSlugIn("work")).toBe("ada");
    expect(tokenIn(liveEntry("work"))).toBe("ada-1");
  });

  it("signs a group out when its only account leaves", async () => {
    const svc = await threeInMain();
    await svc.createGroup("work");
    await svc.moveAccount("ada", "work");
    await svc.moveAccount("ada", "main");
    expect(tokenIn(liveEntry("work"))).toBeNull();
    expect(svc.activeSlugIn("work")).toBeNull();
    expect((await onDisk()).accounts.find((a) => a.slug === "ada")).not.toHaveProperty("group");
  });

  it("won't take the last account out of main", async () => {
    stash("ada", login("ada-1"));
    put(MAIN, login("ada-1"));
    const svc = await started({ accounts: [account("ada", 1)], activeSlug: "ada" });
    await svc.createGroup("work");
    await expect(svc.moveAccount("ada", "work")).rejects.toThrow(/only account/);
    expect(tokenIn(MAIN)).toBe("ada-1");
  });
});

onUnix("using groups side by side", () => {
  async function split() {
    const svc = await threeInMain();
    stash("dora", login("dora-1"));
    await svc.createGroup("work");
    await svc.moveAccount("cleo", "work");
    return svc;
  }

  it("rotates within a group and leaves the other alone", async () => {
    const svc = await split();
    expect(svc.nextSlug()).toBe("bob");
    expect(svc.nextSlug("work")).toBeNull(); // only cleo there
    await svc.swap("bob");
    expect(tokenIn(MAIN)).toBe("bob-1");
    expect(tokenIn(liveEntry("work"))).toBe("cleo-1");
    expect(svc.nextSlug()).toBe("ada");
    expect(svc.isActive("cleo")).toBe(true);
    expect(svc.isActive("ada")).toBe(false);
  });

  it("removing a group brings its accounts home, signs it out and keeps its folder", async () => {
    const svc = await split();
    put(liveEntry("work"), login("cleo-2", FUTURE + 1000));
    await svc.removeGroup("work");
    expect(svc.groups().map((g) => g.id)).toEqual(["main"]);
    expect(svc.list("main").map((a) => a.slug)).toEqual(["ada", "bob", "cleo"]);
    expect(tokenIn(liveEntry("work"))).toBeNull();
    expect(tokenIn("siestadeck-token-cleo")).toBe("cleo-2"); // the renewed one, not the old
    expect(svc.activeSlug).toBe("ada");
    await expect(fs.stat(`${home.current}/.claude-work`)).resolves.toBeTruthy();
    await expect(fs.stat(`${home.current}/bin/claude-work`)).rejects.toThrow();
    await expect(svc.removeGroup("work")).rejects.toThrow(/Unknown group/);
  });

  it("removing an account clears the selection of the group it was in", async () => {
    const svc = await split();
    await svc.remove("cleo");
    expect(svc.activeSlugIn("work")).toBeNull();
    expect(svc.activeSlug).toBe("ada");
  });

  it("hands out commands that open the right directory", async () => {
    const svc = await split();
    const dir = `CLAUDE_CONFIG_DIR='${home.current}/.claude-work'`;
    expect(svc.sessionCommand()).toBe("claude");
    expect(svc.sessionCommand("work")).toBe(`${dir} claude`);
    expect(svc.loginCommand("work", "cleo")).toBe(`${dir} claude auth login --email cleo@example.com`);
    expect(svc.loginCommand()).toBe("claude auth login");
  });

  it("never lets an odd address reach the shell", async () => {
    const svc = await started({
      accounts: [{ ...account("ada", 1), email: "a$(rm -rf x)@b.com" }],
      activeSlug: null,
    });
    expect(svc.loginCommand("main", "ada")).toBe("claude auth login");
  });

  it("adopts a login made in a group into that group", async () => {
    vi.useFakeTimers();
    try {
      const svc = await split();
      svc.pollForNewLogin(undefined, { groupId: "work" });
      await vi.advanceTimersByTimeAsync(10);
      put(liveEntry("work"), login("dora-9"));
      await vi.advanceTimersByTimeAsync(2_100);
      await vi.waitFor(() => expect(svc.activeSlugIn("work")).toBe("dora"));
      expect(svc.groupIdOf("dora")).toBe("work");
      expect(svc.activeSlug).toBe("ada");
    } finally {
      vi.useRealTimers();
    }
  });

  it("moves an account that was signed in to another group on purpose", async () => {
    vi.useFakeTimers();
    try {
      const svc = await split();
      svc.pollForNewLogin(undefined, { groupId: "work" });
      await vi.advanceTimersByTimeAsync(10);
      put(liveEntry("work"), login("bob-9"));
      await vi.advanceTimersByTimeAsync(2_100);
      await vi.waitFor(() => expect(svc.groupIdOf("bob")).toBe("work"));
      expect(svc.list("main").map((a) => a.slug)).toEqual(["ada"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not move an account merely found signed in to another group at startup", async () => {
    const before = await split();
    expect(before.groupIdOf("bob")).toBe("main");
    put(liveEntry("work"), login("bob-9"));
    const svc = new AccountsService();
    await svc.start();
    expect(svc.groupIdOf("bob")).toBe("main");
    expect(tokenIn("siestadeck-token-bob")).toBe("bob-1");
  });
});

describe("logins that are not in use", () => {
  it("saves the outgoing login when Claude Code had renewed it", async () => {
    const svc = await threeInMain();
    put(MAIN, login("ada-2", FUTURE + 1000));
    await svc.swap("bob");
    expect(tokenIn("siestadeck-token-ada")).toBe("ada-2");
    expect(tokenIn(MAIN)).toBe("bob-1");
  });

  it("keeps the MCP sign-ins made on this machine, whoever is signed in", async () => {
    const svc = await threeInMain();
    put(MAIN, { ...login("ada-1"), mcpOAuth: { figma: "secret" } });
    await svc.swap("bob");
    expect(tokenIn(MAIN)).toBe("bob-1");
    expect(blobIn(MAIN)?.mcpOAuth).toEqual({ figma: "secret" });
  });

  it("does not file a stranger's login under the outgoing account", async () => {
    const svc = await threeInMain();
    put(MAIN, login("zoe-1", FUTURE + 1000));
    await svc.swap("bob");
    expect(tokenIn("siestadeck-token-ada")).toBe("ada-1");
  });

  it("uses the renewed login of an account someone signed in to by hand", async () => {
    const svc = await threeInMain();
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
    const svc = await threeInMain();
    refusesRefresh(() => stash("bob", login("bob-2")));
    expect(await svc.refreshTokenFor("bob")).toBe(true);
    expect(await svc.getAccessToken("bob")).toBe("bob-2");
  });

  it("does call it lost when nobody renewed it", async () => {
    const svc = await threeInMain();
    refusesRefresh(() => {});
    expect(await svc.refreshTokenFor("bob")).toBe(false);
  });
});
