import { describe, expect, it } from "vitest";

import { groupChoice, slugFor, targetFor } from "./accountChoice.js";

const active = (group: string) => ({ main: "ada", work: "cleo" })[group] ?? null;

describe("the account a key is set to", () => {
  it("follows the active account when never configured", () => {
    for (const choice of [undefined, ""]) {
      expect(targetFor(choice)).toBe("active");
      expect(slugFor(choice, active)).toBe("ada");
    }
  });

  it("follows the active account of a group", () => {
    expect(targetFor(groupChoice("work"))).toEqual({ activeIn: "work" });
    expect(slugFor(groupChoice("work"), active)).toBe("cleo");
    expect(slugFor(groupChoice("gone"), active)).toBeNull();
  });

  it("stays on one account, active or not", () => {
    expect(targetFor("bob")).toEqual({ slug: "bob" });
    expect(slugFor("bob", active)).toBe("bob");
  });
});
