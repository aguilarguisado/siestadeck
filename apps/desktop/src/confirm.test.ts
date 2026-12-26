import { describe, expect, it } from "vitest";

import { askSharing, confirmMove, confirmRemove, groupCreated, loginNotSeen } from "./confirm.js";
import type { GroupInput } from "./menuModel.js";

const group = (id: string, name: string, slugs: string[], activeSlug: string | null): GroupInput => ({
  id,
  name,
  isMain: id === "main",
  activeSlug,
  accounts: slugs.map((slug) => ({
    slug,
    displayName: slug.toUpperCase(),
    email: "",
    tier: "",
    rateLimitTier: "",
    color: "",
    addedAt: "",
    lastUsedAt: "",
  })),
});
const groups = [group("main", "Main", ["ada", "bob"], "ada"), group("work", "Work", ["cleo"], "cleo")];

describe("confirmMove", () => {
  it("warns about open sessions, and says when the group left behind will switch", () => {
    const active = confirmMove(groups, "ada", "work")!;
    expect(active.message).toBe("Move ADA to Work?");
    expect(active.detail).toMatch(/Main will switch/);
    expect(active.detail).toMatch(/Close any session in Main/);
    expect(confirmMove(groups, "bob", "work")!.detail).not.toMatch(/will switch/);
    expect(confirmMove(groups, "cleo", "main")!.detail).not.toMatch(/will switch/); // nobody left to switch to
  });

  it("asks nothing when there is nothing to do", () => {
    expect(confirmMove(groups, "ada", "main")).toBeNull();
    expect(confirmMove(groups, "ghost", "work")).toBeNull();
    expect(confirmMove(groups, "ada", "ghost")).toBeNull();
  });
});

describe("confirmRemove", () => {
  it("says what is lost and what is kept, and never offers to remove main", () => {
    expect(confirmRemove(groups, "work")!.detail).toMatch(/signed out.*stays in ~\/\.claude-work/);
    expect(confirmRemove(groups, "main")).toBeNull();
    expect(confirmRemove(groups, "ghost")).toBeNull();
  });
});

describe("after the fact", () => {
  it("names the command, or explains why there isn't one", () => {
    expect(groupCreated("Work", "/Users/x/.local/bin/claude-work", true).detail).toMatch(/Type claude-work /);
    expect(groupCreated("Work", null, true).detail).toMatch(/already taken/);
  });

  it("says whether the group shares the user's setup, as was chosen", () => {
    expect(askSharing("Work").options).toEqual(["Share", "Start empty"]);
    expect(groupCreated("Work", null, true).detail).toMatch(/shares your settings/);
    expect(groupCreated("Work", null, false).detail).toMatch(/shares nothing/);
  });

  it("points at the way out when Claude Code can't see the login", () => {
    expect(loginNotSeen("Work").detail).toMatch(/Log in to ▸ Work/);
  });
});
