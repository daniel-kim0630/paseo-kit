# usage-clock-legacy

Token cost, plan limits and a live Claude prompt cache clock for **Paseo apps that still have the 0.5 to 0.7 plugin loader**. It installs from a GitHub ZIP with the app's **Install directory** button: no git, npm or `paseo` command needed.

On an official Paseo 0.11.1 or later, use [`ccusage-stats`](../ccusage-stats) instead.

## Which plugin do I need?

Some builds show a newer version number than their plugin loader has. Go by what the loader says when you install:

| What you see | Use |
| --- | --- |
| `ccusage-stats` is refused with an error about unrecognized keys in `paseo-plugin.json`, or a missing `index.ts` | `usage-clock-legacy` |
| `usage-clock-legacy` is refused because of its `index.ts` (Paseo 0.8 and later) | `ccusage-stats` |

## Install (Windows, from the ZIP)

1. On <https://github.com/daniel-kim0630/paseo-kit>, choose **Code > Download ZIP**.
2. Right-click the ZIP, **Extract All**, and pick a folder that can stay where it is, such as `C:\Users\<you>\paseo-plugins`. Paseo runs the plugin from this folder, so do not use a temporary one.
3. In File Explorer, open folders until you see `index.ts` and `paseo-plugin.json`. Windows usually adds a folder of the same name, so the path is often

   ```text
   C:\Users\<you>\paseo-plugins\paseo-kit-main\paseo-kit-main\plugins\usage-clock-legacy
   ```

   Click the address bar and copy the path, without quotes.
4. In Paseo, open **Settings > Plugins** and turn on **Enable plugins**. Plugins are trusted code with access to your computer.
5. Paste the path, leave the plugin ID as `usage-clock-legacy`, and press **Install directory**.
6. **Usage & cache clock** appears in the sidebar. The first look reads your whole history and can take a minute; it shows its progress.

The folder is on the computer the Paseo daemon runs on. On macOS and Linux the steps are the same with that system's paths.

**Update:** download the ZIP again, replace the files in the same folder, and press **Reload** on the plugin in **Settings > Plugins**.

**Moved the folder?** Press **Remove** on the plugin and install it from the new path.

## What it shows

**Usage & cache clock** (sidebar, or the Command Center):

- Every open Claude Code and Codex session, with the Claude cache that goes cold next on top.
- Claude and Codex plan limits: share left and reset time.
- Cost, tokens and cache hit rate for today, 7 days, 30 days and this month; cost per day; a table by model. Press a day to see its models.

**Session panel** (Command Center > **Open session usage & cache clock** on an agent): the cache countdown, what the next message's context costs while warm and once cold, how full the context window is, the session's cost, tokens and hit rate by model, and the plan's limits and balance.

**Composer chips** (loader 0.7 only; 0.5 and 0.6 have none), up to three per agent:

| Chip | Example | Shows | Opens |
| --- | --- | --- | --- |
| Cache & context | `52:10 · 42% · 84k/200k` | Time until Claude's cache goes cold, then how much of the context window is in use. Codex has no clock: `18% · 180k/1M`. | Session panel |
| Session | `92% · $1.24` (Codex: `92% · 20 cr · $0.80`) | Cache hit rate and estimated cost (with Codex credits at `$0.04/cr`). | Session panel |
| Plan | `5h 91% · 7d 78% · M 58% · Bal 42 cr / 18 $` | Share **left** of each limit (`M` is the month) and the credits and money left. | Usage & cache clock |

The plan chip only has what is known: each period once, with the tightest number when a plan reports it twice, and no chip when there is nothing. The balance is rounded down.

### How fresh the numbers are

| What | Updated |
| --- | --- |
| Cache countdown | Every second, in the app alone |
| Sessions that are running or on screen | Every 10 seconds, and 2 seconds after a turn starts or ends |
| Other sessions | Every 5 minutes, and at once when you open them |
| Monthly budget, Codex limits, cost totals | Every minute |
| Claude limits | Every 5 minutes (`minRefreshMinutes`), while a Claude session is running or on screen |
| Use outside Paseo, in a log untouched for a day | Within 10 minutes |

In a minimized or fully covered window, chip and panel polling pauses and catches up when the window is back. The plugin opens only logs that grew. It lists the main log folders about once a minute (sooner while it looks for a new session), plus an active Claude session's `subagents` folder during its 10-second check, so antivirus software has little to scan.

### The cache clock

Claude keeps a conversation's prompt cached for 5 minutes or 1 hour, counted from the start of the last request that used it. The clock reads which one applies from Claude Code's log.

| Clock | Meaning |
| --- | --- |
| `52:10` | Warm. The next message reads the conversation from cache. Yellow when little time is left. |
| `Cold` | Expired. The next message writes the whole conversation to the cache again. |
| `Compacted` | The conversation was compacted; the next message starts a new, smaller cache. |
| `New model` | Another model is selected than the one with the cache. Switching back in time finds it again. |

The clock is an estimate from the log: Anthropic can drop a cache earlier, and changed tools or instructions also start a new one. Codex does not log how long its cache lives, so it has no clock.

### The context window

The tokens are those of the main conversation after its last reply. Codex logs its window. Claude Code does not, so it is worked out from the selected model: 1M for Fable, Opus 4.7, Sonnet 5, Haiku 5.5 and later, and for a model selected with `[1m]`; 200K for older ones. `CLAUDE_CODE_DISABLE_1M_CONTEXT` and, for models Claude Code does not know, `CLAUDE_CODE_MAX_CONTEXT_TOKENS` count when they are set for the Paseo daemon. If the number is wrong, as it can be behind a company gateway, set `contextWindows` below. Claude Code may compact well before the window is full.

## Costs

Costs are API list prices, checked on 2026-12-28, not what a subscription charges. Included are, among others, `claude-opus-5-6`, `claude-sonnet-5-6`, `gpt-6.3-astra` and `gpt-6.2-sol`, with 5-minute and 1-hour cache writes, long-prompt prices and fast mode. A model without a known price counts as $0 and is named on the screen; add its price below. No fast mode price was known for the two Claude 5.6 models, so they count at the standard price there.

Only Claude Code and Codex are counted, on the daemon's computer. Use inside WSL is not seen by a daemon on Windows, and the other way round.

## Plan limits

- **Claude:** the plugin runs Claude Code's own `claude -p /usage` on the daemon's computer, only while a view is open and at most every 5 minutes. It uses no tokens. The composer chips count as an open view while a Claude session is running or on screen, and share the same 5 minutes; when the app starts they ask once for any open Claude session. Claude Code must be signed in with a Claude plan; an API key, Bedrock, Vertex or a `claude setup-token` token has no limits to show.
- **Codex:** read from Codex's logs, so they are as old as the last Codex reply. An API key has none.

Monthly limits, spend limits and usage credits are read too: from `/usage` for Claude, and for Codex from its monthly window, the monthly limit a workspace sets per member, and its credits. The wording of Claude's spend lines was taken from its documentation, not from a company account; if yours are not recognized, use `monthlyBudget`.

### A monthly budget

When the plan does not tell what is left, set `monthlyBudget` below. Every minute, the plugin subtracts this calendar month's use in the logs on this computer, at API list prices (Codex credits at $0.04 each). It is an estimate: use on other computers and special company prices are not in it. The plan's own numbers always win, and nothing is shown twice. The budget also works with `"claudeLimits": false`.

## Options

These loaders have no plugin settings. Options go in an optional file, `C:\Users\<you>\.paseo\usage-clock.json` (or `usage-clock.json` in `PASEO_HOME`); changes apply without a reload:

```json
{
  "claudeLimits": true,
  "claudePath": "C:\\Users\\<you>\\AppData\\Roaming\\npm\\claude.cmd",
  "minRefreshMinutes": 5,
  "contextWindows": { "claude": 200000, "claude-opus-5-6": 1000000 },
  "monthlyBudget": { "claude": 200, "codex": 100, "codexCredits": 2500 },
  "prices": {
    "some-model": { "input": 3, "output": 15, "cacheRead": 0.3 }
  }
}
```

All fields are optional; leave out what you do not need.

| Field | Meaning |
| --- | --- |
| `contextWindows` | Context window in tokens, by model name, or for all models of `claude` or `codex`. Wins over what the logs say. |
| `monthlyBudget` | What may be spent per calendar month: dollars for `claude` and `codex`, credits for `codexCredits`. |

A file with a mistake pauses the Claude limits and all options until it is fixed; the limits card shows what is wrong. `claudePath` is only needed when Claude Code is not found. Prices are dollars per million tokens; `cacheWrite` and `cacheWrite1h` default to 1.25 and 2 times `input`.

Logs are read from `CLAUDE_CONFIG_DIR` or `~/.claude`, and `CODEX_HOME` or `~/.codex`.

## Privacy

The plugin reads the logs locally, makes no network requests and reads no sign-in tokens. Only `claude -p /usage` goes online, with Claude Code's own sign-in; `"claudeLimits": false` turns it off.

## If something is wrong

Press **Logs** on the plugin in **Settings > Plugins**.

| Problem | Do this |
| --- | --- |
| "Install directory" cannot find the manifest | The path must end in the folder that holds `index.ts`; see step 3. |
| "Claude Code was not found" | Run `where claude` in a Command Prompt and set `claudePath` to the `.exe` or `.cmd` it prints. |
| No usage for a session | It appears after the first reply. Check `CLAUDE_CONFIG_DIR` and `CODEX_HOME` if you use them. |

## Develop

```bash
npm install
npm run typecheck
npm test
# Installs and calls the plugin in a real daemon with a temporary home:
npm install --prefix /tmp/paseo-0.5.0 @getpaseo/server@0.5.0
npm run verify:host -- /tmp/paseo-0.5.0
```

`index.ts` is compiled twice by the old loader, which cuts out `plugin.…()` statements by name; read the comment at its top before changing it. There must be no runtime npm dependencies, because a ZIP has no `node_modules`.
