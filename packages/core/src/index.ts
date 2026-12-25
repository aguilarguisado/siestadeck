/**
 * `@siesta/core` — the UI-agnostic half of siesta.
 *
 * Everything a host needs to read Claude Code quota, manage the account
 * registry, and follow the live session. Nothing in here knows about Stream
 * Deck keys, tray icons, SVG, or rendering of any kind.
 *
 * **Membership rule.** A symbol is public only if a host calls it, or if it
 * names a type appearing in the signature of something a host calls. Everything
 * else is an implementation detail: `package.json`'s `exports` map has a single
 * `"."` entry, so "absent from this file" means "not reachable".
 *
 * Deliberately internal — listed so the omissions read as decisions rather than
 * oversights: `keychain.ts`, `credentialStore.ts`, `oauthRefresh.ts` (credential
 * handling is `accountsService`'s job and nothing outside should reach past it),
 * `groups.ts` and `claudeDirs.ts` (the files behind an account group),
 * `idle.ts`, `log()` itself, and every policy helper except `MAIN_GROUP`.
 * Also internal: `claudeSettingsJson` and `readClaudeSettings`, because
 * `updateClaudeSettings(fn)` is the only safe way to touch a file Claude Code
 * owns; `MIN_AUTO_POLL_MS`, because the clamp is enforced in the service and a
 * host's settings form can't import it anyway (the Property Inspector is plain
 * HTML in a webview); and `resetLogger`, which only core's own tests need.
 *
 * **Hosts are separate processes, not separate instances.** Each gets its own
 * module registry and therefore its own singletons, which is why this file
 * exports singletons rather than factories. The classes come along so consumers
 * can name the type; note `QuotaRegistry` binds the module-level
 * `accountsService`, so a second instance would not be independent.
 */

// ── host seam ───────────────────────────────────────────────────────────────
// Bind once at startup, before accountsService.start(). Anything logged before
// that is silently dropped — the default sink is a no-op, not console.
export { setLogger, type Logger } from "./log.js";

// ── services ────────────────────────────────────────────────────────────────
export { accountsService, AccountsService, type Account, type AccountGroup } from "./accounts.js";
export { quotaRegistry, QuotaRegistry, type AutoTarget } from "./quota.js";
export {
  activeSessionService,
  ActiveSessionService,
  type ActiveSessionSnapshot,
} from "./activeSession.js";

// ── snapshot shapes ─────────────────────────────────────────────────────────
// BackoffReason is load-bearing, not incidental: a host that renders "WAIT" vs
// "LOG IN" has to switch on it.
export type {
  QuotaSnapshot,
  QuotaWindowSnapshot,
  BackoffReason,
} from "./quotaPolicy.js";

// ── account groups ──────────────────────────────────────────────────────────
// The id of the group plain `claude` belongs to, for hosts that name one.
export { MAIN_GROUP } from "./accountsPolicy.js";

// ── platform + owned files ──────────────────────────────────────────────────
export { isMac, isWindows } from "./platform.js";
export { updateClaudeSettings, type ClaudeSettings } from "./claudeSettings.js";

// ── host-side shell utilities ───────────────────────────────────────────────
// Plain cross-platform Node helpers a host may use or ignore. No core service
// calls either of these — a data service has no business grabbing the user's
// attention, so the decision of whether to notify lives in the host.
export { openTerminalWithCommand, notify } from "./terminal.js";
