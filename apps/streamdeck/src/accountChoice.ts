import { MAIN_GROUP, type AutoTarget } from "@siesta/core";

/**
 * The `account` setting of a key, as its Property Inspector dropdown saves it:
 *
 *  - `""` or absent — whoever is active in the main group
 *  - `"group:<id>"` — whoever is active in that group
 *  - anything else — that one account, by slug (a slug never contains a colon)
 */
export type AccountChoice = string | undefined;

const GROUP_PREFIX = "group:";

export function groupChoice(groupId: string): string {
  return `${GROUP_PREFIX}${groupId}`;
}

/** What the registry should keep current for a key with this choice. */
export function targetFor(choice: AccountChoice): AutoTarget {
  if (!choice) return "active";
  if (choice.startsWith(GROUP_PREFIX)) return { activeIn: choice.slice(GROUP_PREFIX.length) };
  return { slug: choice };
}

/** The account this choice means right now; null when that group has none. */
export function slugFor(
  choice: AccountChoice,
  activeSlugIn: (groupId: string) => string | null,
): string | null {
  const target = targetFor(choice);
  if (target === "active") return activeSlugIn(MAIN_GROUP);
  if (typeof target === "object" && "activeIn" in target) return activeSlugIn(target.activeIn);
  return choice ?? null;
}
