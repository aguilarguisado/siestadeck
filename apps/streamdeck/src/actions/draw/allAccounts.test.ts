import { describe, expect, it } from "vitest";
import type { QuotaSnapshot } from "@siesta/core";

import { drawAllAccounts, pickAccounts } from "./allAccounts.js";

const NOW = 1_000_000_000_000;

function snap(sevenDay: number | null, over: Partial<QuotaSnapshot> = {}): QuotaSnapshot {
  return {
    slug: null,
    fiveHour: { utilization: 0.05, resetsAt: null },
    sevenDay: sevenDay == null ? null : { utilization: sevenDay, resetsAt: null },
    perModel: { fable: { utilization: 0.33, resetsAt: null } },
    fetchedAt: new Date(NOW),
    cooldownUntil: null,
    ...over,
  };
}

const accounts = (...names: string[]) =>
  names.map((n) => ({ slug: n, displayName: n, color: "#123456" }));

function draw(names: string[], snaps: Record<string, QuotaSnapshot> = {}, window?: "5h" | "7d" | "fable") {
  return drawAllAccounts({
    accounts: accounts(...names),
    snapshotFor: (slug) => snaps[slug],
    isActive: (slug) => slug === "ada",
    window,
    now: NOW,
  }).svg;
}

describe("drawAllAccounts", () => {
  it("shows each account's weekly number unless told otherwise", () => {
    const snaps = { ada: snap(0.57), bob: snap(0.97) };
    const svg = draw(["ada", "bob"], snaps);
    expect(svg).toContain(">57%<");
    expect(svg).toContain(">97%<");
    expect(svg).toContain(">7D<");
    expect(draw(["ada"], snaps, "fable")).toContain(">33%<");
    expect(draw(["ada"], snaps, "5h")).toContain(">5%<");
  });

  it("outlines the account in use, and only that one", () => {
    const outlined = /stroke="#F4F6FA"[^>]*>\s*<text[^>]*>([^<]*)</g;
    expect([...draw(["bob", "ada", "cyd"]).matchAll(outlined)].map((m) => m[1])).toEqual(["ada"]);
    expect(draw(["bob"])).not.toMatch(outlined);
  });

  it("tells no reading apart from zero", () => {
    expect(draw(["ada", "bob"], { ada: snap(0) })).toMatch(/>0%<[\s\S]*>--</);
    expect(draw(["ada"], { ada: snap(null) })).toContain(">--<");
  });

  it("says LOG IN instead of a number that can no longer be checked", () => {
    const lost = snap(0.5, { cooldownUntil: new Date(NOW + 60_000), cooldownReason: "auth" });
    expect(draw(["ada"], { ada: lost })).toContain("LOG IN");
    expect(draw(["ada"], { ada: lost })).not.toContain("50%");
    const over = snap(0.5, { cooldownUntil: new Date(NOW - 1), cooldownReason: "auth" });
    expect(draw(["ada"], { ada: over })).toContain(">50%<");
    const rate = snap(0.5, { cooldownUntil: new Date(NOW + 60_000), cooldownReason: "rate" });
    expect(draw(["ada"], { ada: rate })).toContain(">50%<");
  });

  it("counts the accounts that don't fit", () => {
    const svg = draw(["a", "b", "c", "d", "e", "f"]);
    expect(svg).toContain(">7D +2<");
    expect(svg).not.toContain(">e<");
  });

  it("says what an empty second key is waiting for", () => {
    const second = (names: string[]) =>
      drawAllAccounts({ accounts: accounts(...names), snapshotFor: () => undefined, isActive: () => false, page: "2" }).svg;
    expect(second(["a", "b", "c"])).toContain("no 5th account");
    expect(second(["a", "b", "c", "d", "e"])).toContain(">e<");
    expect(second([])).toContain("no accounts");
  });

  it("shortens long names, escapes odd ones, and copes with none", () => {
    expect(draw(["averylongaccountname"])).toContain(">averylon…<");
    expect(draw(["a<b"])).toContain("a&lt;b");
    expect(draw([])).toContain("no accounts");
  });
});

describe("pickAccounts", () => {
  const pick = (names: string, inUse: string, page?: "" | "1" | "2") => {
    const list = [...names].map((slug) => ({ slug }));
    const { shown, hidden } = pickAccounts(list, (slug) => inUse.includes(slug), page);
    return `${shown.map((a) => a.slug).join("")}+${hidden}`;
  };

  it("takes the oldest four, and always the ones in use", () => {
    expect(pick("abc", "a")).toBe("abc+0");
    expect(pick("abcdef", "b")).toBe("abcd+2");
    expect(pick("abcdef", "f")).toBe("abcf+2");
    // One per group.
    expect(pick("abcdef", "ef")).toBe("abef+2");
    expect(pick("abcdef", "bcdef")).toBe("bcde+2");
  });

  it("numbered pages leave nobody out between them, whoever is in use", () => {
    expect(pick("abcdef", "f", "1")).toBe("abcd+2");
    expect(pick("abcdef", "f", "2")).toBe("ef+0");
    expect(pick("abcdefghi", "a", "2")).toBe("efgh+1");
    expect(pick("abc", "a", "2")).toBe("+0");
  });
});
