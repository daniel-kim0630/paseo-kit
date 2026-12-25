# ccusage-stats

Token usage and estimated cost of your coding agents, powered by ccusage.

This is the [daniel-kim0630/paseo-kit](https://github.com/daniel-kim0630/paseo-kit) fork of [a31521424/paseo-kit](https://github.com/a31521424/paseo-kit). It adds:

- Costs for `claude-opus-5-6`, `claude-sonnet-5-6`, `gpt-6.3-astra` and `gpt-6.2-sol` where ccusage's own table has no price yet.
- The session's cache hit rate on the composer pill (`142K · 92%`).
- Codex plan limits next to the Claude ones, and the share left as well as the share used.

See [OVERVIEW.md](OVERVIEW.md) for what it shows, how it works and its limits.

## Install

```bash
paseo plugin install github:daniel-kim0630/paseo-kit:plugins/ccusage-stats
```

Or from a local clone of [paseo-kit](../../README.md):

```bash
cd plugins/ccusage-stats && npm install
paseo plugin install "$PWD"
```

Requires Paseo 0.11.1 or later with plugins enabled on the daemon.

Claude plan limits (5-hour and weekly) are optional and off by default: turn them on in the plugin's settings. When on, the daemon runs Claude Code's own `/usage` on its host, at most every 5 minutes (configurable) and only while a Paseo view is open; with a `claude setup-token` token it opens `/usage` in an interactive Claude Code session through the system `script` command. Claude Code fetches the numbers with its own sign-in; the plugin never reads a Claude token and makes no network requests of its own. See [OVERVIEW.md](OVERVIEW.md#claude-plan-limits-optional-off-by-default).

Codex plan limits are on by default: the daemon reads the limits Codex records in its session logs (`CODEX_HOME` or `~/.codex`), on macOS, Linux and Windows. No process is started and nothing is sent. See [OVERVIEW.md](OVERVIEW.md#codex-plan-limits-on-by-default).

## Develop

```bash
npm run typecheck
npm test                       # node --test, no extra dependencies
npm run usage:live             # runs claude -p /usage on this host and prints what was parsed
npm run usage:live interactive # the interactive fallback
paseo plugin reload ccusage-stats
paseo plugin logs ccusage-stats
```
