import { describe, expect, it } from "vitest";
import type { Account, QuotaSnapshot } from "@siesta/core";

import { UNKNOWN } from "./format.js";
import {
  buildMenuModel,
  namedRows,
  supportsSubtitles,
  type GroupInput,
  type MenuInput,
  type MenuRow,
} from "./menuModel.js";

const NOW = new Date("2026-09-17T12:00:00Z");
const inSeconds = (s: number) => new Date(NOW.getTime() + s * 1000);

function account(slug: string, overrides: Partial<Account> = {}): Account {
  return {
    slug,
    displayName: slug,
    email: `${slug}@example.com`,
    tier: "max",
    rateLimitTier: "max_20x",
    color: "#B5483A",
    addedAt: "2026-01-01T00:00:00.000Z",
    lastUsedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function snapshot(overrides: Partial<QuotaSnapshot> = {}): QuotaSnapshot {
  return {
    slug: null,
    fiveHour: { utilization: 0.18, resetsAt: inSeconds(75 * 60) },
    sevenDay: { utilization: 0.76, resetsAt: inSeconds(2 * 86400 + 3 * 3600) },
    perModel: { fable: { utilization: 0.85, resetsAt: null } },
    fetchedAt: NOW,
    cooldownUntil: null,
    ...overrides,
  };
}

function group(id: string, slugs: string[], activeSlug: string | null = slugs[0] ?? null): GroupInput {
  return {
    id,
    name: id === "main" ? "Main" : id.toUpperCase(),
    isMain: id === "main",
    activeSlug,
    accounts: slugs.map((s) => account(s)),
  };
}

const signedOut = snapshot({ cooldownUntil: inSeconds(1800), cooldownReason: "auth" });
const rateLimited = snapshot({ cooldownUntil: inSeconds(47), cooldownReason: "rate" });

function build(overrides: Partial<MenuInput> = {}, snaps: Record<string, QuotaSnapshot> = {}) {
  return buildMenuModel({
    groups: [group("main", ["ada", "bob"])],
    snapshotFor: (slug) => snaps[slug],
    now: NOW,
    subtitles: true,
    ...overrides,
  });
}

const labels = (rows: readonly MenuRow[]) => rows.map((r) => (r.kind === "separator" ? "---" : r.label));
const row = (rows: readonly MenuRow[], id: string) => {
  const found = namedRows(rows).find((r) => r.id === id);
  if (!found) throw new Error(`no ${id} row`);
  return found;
};
const accountRow = (rows: readonly MenuRow[], slug: string) => {
  const found = row(rows, `account:${slug}`);
  if (found.kind !== "account") throw new Error("not an account row");
  return found;
};

const ONE_LINE = "5h 18% (1h 15m) · 7d 76% (2d 3h) · Fable 85%";

describe("buildMenuModel", () => {
  it("lists every account, then login, groups and quit", () => {
    expect(labels(build().rows)).toEqual([
      "ada",
      "bob",
      "---",
      "Log in to Claude…",
      "Account groups",
      "---",
      "Quit Siesta",
    ]);
  });

  it("offers no Refresh row — opening the menu is the refresh", () => {
    expect(namedRows(build().rows).map((r) => r.label)).not.toContain("Refresh");
  });

  describe("an account row", () => {
    it("shows the account's own three windows under its name", () => {
      const { rows } = build({}, { ada: snapshot(), bob: snapshot({ fiveHour: { utilization: 1, resetsAt: null } }) });
      expect(accountRow(rows, "ada").detail).toBe(ONE_LINE);
      expect(accountRow(rows, "bob").detail).toBe("5h 100% · 7d 76% (2d 3h) · Fable 85%");
    });

    it("leaves out a window the account isn't given, and says when there is nothing at all", () => {
      const { rows } = build({}, { ada: snapshot({ fiveHour: null }) });
      expect(accountRow(rows, "ada").detail).toBe("7d 76% (2d 3h) · Fable 85%");
      expect(accountRow(rows, "bob").detail).toBe("No data yet");
    });

    it("ticks the account in use, whose click has nowhere to go, and switches to any other", () => {
      const { rows } = build();
      expect(accountRow(rows, "ada")).toMatchObject({ checked: true, action: undefined });
      expect(accountRow(rows, "bob")).toMatchObject({ checked: false, action: { type: "swap", slug: "bob" } });
    });

    it("offers to sign in when the login is lost, without a countdown that a sign-in would end", () => {
      const { rows } = build({}, { ada: signedOut, bob: signedOut });
      for (const slug of ["ada", "bob"]) {
        expect(accountRow(rows, slug).detail).toBe("Signed out — click to sign in again");
        expect(accountRow(rows, slug).action).toEqual({ type: "login", groupId: "main", slug });
      }
    });

    it("keeps the last numbers while rate limited, and says how long", () => {
      const { rows } = build({}, { ada: rateLimited });
      expect(accountRow(rows, "ada").detail).toBe(`${ONE_LINE} · rate limited, retry in 47s`);
      const almost = snapshot({ cooldownUntil: new Date(NOW.getTime() + 500), cooldownReason: "rate" });
      expect(accountRow(build({}, { ada: almost }).rows, "ada").detail).toBe(`${ONE_LINE} · rate limited`);
    });

    it("ignores a cooldown that has already expired", () => {
      const over = snapshot({ cooldownUntil: inSeconds(-1), cooldownReason: "auth" });
      expect(accountRow(build({}, { ada: over }).rows, "ada").detail).toBe(ONE_LINE);
    });

    it("puts the numbers beside the name where macOS has no second line", () => {
      const { rows } = build({ subtitles: false }, { ada: snapshot() });
      expect(accountRow(rows, "ada")).toMatchObject({ label: `ada — ${ONE_LINE}`, detail: undefined });
    });
  });

  it("says so when there are no accounts, and still offers a way in and out", () => {
    const { rows, trayTitle } = build({ groups: [group("main", [])] });
    expect(labels(rows)).toEqual(["No accounts yet", "---", "Log in to Claude…", "Account groups", "---", "Quit Siesta"]);
    expect(trayTitle).toBe(UNKNOWN);
  });

  describe("with several groups", () => {
    const groups = [group("main", ["ada", "bob"]), group("work", ["cleo"]), group("empty", [])];

    it("puts each account under its group, and lets every group have one in use", () => {
      const { rows } = build({ groups });
      expect(labels(rows)).toEqual([
        "Main", "ada", "bob", "---",
        "WORK", "cleo", "---",
        "EMPTY", "No accounts yet", "---",
        "Open session in", "Log in to", "Account groups", "---",
        "Quit Siesta",
      ]);
      expect(row(rows, "group:work").kind).toBe("header");
      expect(accountRow(rows, "ada").checked && accountRow(rows, "cleo").checked).toBe(true);
    });

    it("falls back to plain lines for the headings on an older macOS", () => {
      expect(row(build({ groups, subtitles: false }).rows, "group:work").kind).toBe("info");
    });

    it("opens sessions and logs in per group", () => {
      const { rows } = build({ groups });
      expect(row(rows, "openSession:work")).toMatchObject({ action: { type: "openSession", groupId: "work" } });
      expect(row(rows, "login:work")).toMatchObject({ action: { type: "login", groupId: "work" } });
    });

    it("signs a lapsed account back in where it lives", () => {
      const { rows } = build({ groups }, { cleo: signedOut });
      expect(accountRow(rows, "cleo").action).toEqual({ type: "login", groupId: "work", slug: "cleo" });
    });

    it("moves any account to any group, ticking the one it is in", () => {
      const { rows } = build({ groups });
      expect(row(rows, "move:ada:main")).toMatchObject({ checked: true });
      expect(row(rows, "move:ada:work")).toMatchObject({
        checked: false,
        action: { type: "moveAccount", slug: "ada", groupId: "work" },
      });
    });

    it("can remove any group but main", () => {
      const removable = namedRows(build({ groups }).rows).filter((r) => r.id.startsWith("removeGroup:"));
      expect(removable.map((r) => r.id)).toEqual(["removeGroup:work", "removeGroup:empty"]);
    });
  });

  it("offers only to create a group while there is just main", () => {
    const menu = row(build().rows, "groups");
    expect(menu.kind === "submenu" && labels(menu.rows)).toEqual(["New group…"]);
  });

  describe("tray title", () => {
    it("is the 5h percentage of the account plain claude is using", () => {
      const groups = [group("main", ["ada", "bob"], "bob"), group("work", ["cleo"])];
      const snaps = { ada: snapshot(), bob: snapshot({ fiveHour: { utilization: 0.42, resetsAt: null } }), cleo: snapshot() };
      expect(build({ groups }, snaps).trayTitle).toBe("42%");
    });

    it("falls back to the weekly window, labelled, for an account with no 5h one", () => {
      expect(build({}, { ada: snapshot({ fiveHour: null }) }).trayTitle).toBe("7d 76%");
      expect(build({}, { ada: snapshot({ fiveHour: null, sevenDay: null }) }).trayTitle).toBe(UNKNOWN);
    });

    it("is unknown before the first fetch, and while signed out rather than a stale number", () => {
      expect(build().trayTitle).toBe(UNKNOWN);
      expect(build({}, { ada: signedOut }).trayTitle).toBe(UNKNOWN);
    });

    it("keeps showing the last number while rate limited", () => {
      expect(build({}, { ada: rateLimited }).trayTitle).toBe("18%");
    });
  });

  it("keeps ids unique across every layout, or Electron would address the wrong item", () => {
    for (const { rows } of [
      build(),
      build({ groups: [group("main", ["ada"]), group("work", ["bob"]), group("other", [])] }),
      build({ groups: [group("main", [])] }),
    ]) {
      const ids = namedRows(rows).map((r) => r.id);
      expect(new Set(ids).size).toBe(ids.length);
    }
  });
});

describe("supportsSubtitles", () => {
  it("starts at macOS 14.4", () => {
    expect(["12.6", "14.3.1", "14.4", "15.0", "27.2.1"].map(supportsSubtitles)).toEqual([
      false, false, true, true, true,
    ]);
  });
});
