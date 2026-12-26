# Security Policy

## Supported versions

| Version | Supported |
|---------|-----------|
| 0.0.x   | ✅        |

siestadeck is pre-release; only the most recent published version is supported.

## Reporting a vulnerability

**Please do not open a public GitHub issue for security vulnerabilities.** Instead, report privately by email:

**Contact:** `4genticdev@gmail.com`
**Subject prefix:** `[siestadeck Security]`

Please include:

- A description of the issue and the impact you believe it has.
- Steps to reproduce, or a proof-of-concept if you have one.
- The plugin version (from `manifest.json` or the Stream Deck plugin store listing) and your OS version.
- Whether you would like to be credited in the changelog if the issue is confirmed.

## Triage

- We aim to acknowledge new reports within **7 days**.
- For confirmed issues we will work with you on a fix and coordinated disclosure timeline. The default disclosure window is **90 days**; we are happy to coordinate something shorter if a fix is ready earlier.

## Scope

siestadeck handles sensitive material — Anthropic OAuth tokens, account metadata, and shells out to OS-level tooling. Security-relevant areas of the codebase include:

- **Credential storage** — `packages/core/src/keychain.ts`, `packages/core/src/accounts.ts`. Reads/writes macOS Keychain entries, including Claude Code's own entry for each account group; never logs token contents.
- **OAuth requests** — `packages/core/src/quota.ts`. Sends bearer-authenticated `GET` requests to `https://api.anthropic.com/api/oauth/usage`. Two more Anthropic endpoints are used: `https://api.anthropic.com/api/oauth/profile` to confirm whose login a token is (`packages/core/src/accounts.ts`), and `https://console.anthropic.com/v1/oauth/token` to renew an expired one (`packages/core/src/oauthRefresh.ts`). No others are contacted.
- **Shell-out** — `packages/core/src/terminal.ts`. Uses `osascript` to launch Terminal.app for OAuth login/logout and for sessions in an account group. No untrusted input is interpolated into the script. `apps/desktop/src/prompt.ts` asks for a group's name the same way, passing its text as arguments.
- **Account groups** — `packages/core/src/groups.ts`. Creates `~/.claude-<group>` (links to `~/.claude` and a `0600` copy of the MCP server list, or neither if the group was created empty) and the shell script `~/.local/bin/claude-<group>`. The group's id is reduced to letters, digits and dashes, and files siesta did not create are never replaced or deleted.
- **Local file reads** — `packages/core/src/activeSession.ts`. Read-only access to the JSONL session transcripts in `~/.claude/` and in each account group's directory.

If you find that any of these surfaces leak secrets, accept unsafe input, or interact with unexpected network or filesystem locations, that is in scope.

Out of scope: vulnerabilities in upstream dependencies that have not been disclosed by the dependency's maintainers (please report to them first); the Stream Deck SDK itself; Anthropic's API.

## Public disclosure

After a fix has shipped we will publish details in `CHANGELOG.md` and, if appropriate, a GitHub Security Advisory.
