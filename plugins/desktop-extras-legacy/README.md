# desktop-extras-legacy

[`elevated-dark`](../elevated-dark), [`finder-links-legacy`](../finder-links-legacy), [`composer-keys-legacy`](../composer-keys-legacy) and a panel with the **files an agent edited** in **one plugin**, for **Paseo apps that still have the 0.5 to 0.7 plugin loader**, whatever version number they show. Paseo runs a separate Node process for every plugin, so this one needs one process instead of three, and the panel adds none. It installs from a GitHub ZIP with the app's **Install directory** button: no git, npm or `paseo` command needed. It uses no tokens.

| Feature | What you get | Details |
| --- | --- | --- |
| Themes | **Elevated Emerald**, **Azure** and **Contrast** in **Settings > Appearance > Theme** | [elevated-dark](../elevated-dark/README.md) |
| File links | Click a file link in a reply to show it in File Explorer or Finder; **Alt**+click (Option on a Mac) opens it in its default app | [finder-links-legacy](../finder-links-legacy/README.md#which-paths-work) |
| Composer | **Ctrl+Enter** (Cmd+Enter) sends and **Enter** adds a line; **↑** and **↓** in an empty composer bring back sent messages. Works with Korean input | [composer-keys-legacy](../composer-keys-legacy/README.md) |
| Edited files | Which files the agent edited in each turn and in the whole session, with `+N −M` lines | [below](#edited-files) |

To send with Enter again, open the Command Center (Ctrl+K, Cmd+K on a Mac) and choose **Composer: send with Enter**.

Paseo 0.8 and later refuse this plugin because of its `index.ts`.

## Edited files

In an agent's chat, open the Command Center (Ctrl+K, Cmd+K on a Mac) and choose **Show edited files (+/− lines)**. The panel opens next to the chat, or as a tab in apps that cannot do that.

- The latest turn is open; click another one to see its files. **Show all files** adds up the whole session.
- Click a file to show it in File Explorer or Finder.
- While the agent works, the panel follows by itself.

What the numbers mean:

- Every edit counts: a line changed twice is `+2 −2`. They are not the difference to the last commit; Paseo's **Changes** shows that.
- Only edits made with the agent's file tools count, including those of its subagents. **Files changed by a command are missing**, for example by a script, `sed` or `git`.
- `~` marks an estimate.

| Agent | Source |
| --- | --- |
| Claude Code, Codex | The session log the agent itself writes, in `~/.claude/projects` or `~/.codex/sessions` (or below `CLAUDE_CONFIG_DIR` or `CODEX_HOME`). It has every file edited by file tools; rare edits without a recorded diff are marked `~` |
| Gemini and others, or no log found | The chat as Paseo keeps it. Paseo cuts long diffs and shows only one file per Codex patch, so numbers can be too low |

**Load:** closed or behind another tab, the panel does nothing: no timer, no file access, no request. In view, it asks when a turn starts or ends, and every 5 seconds while the agent works. The daemon checks the log size and reads only newly appended lines, re-listing Claude's `subagents` folder when the main log grows or every 30 seconds (and today's Codex folder every 10 seconds when reading Codex). The first look at a session reads its whole log once; on an M1 Pro, 126 MB took 0.1 seconds. It never runs `git` or any other program, and uses no tokens.

## Switch from the three separate plugins

Use either this plugin or the three separate ones, not both.

1. In **Settings > Plugins**, press **Remove** on `elevated-dark`, `finder-links-legacy` and `composer-keys-legacy`, as far as you have them. This does not delete any files.
2. Install this plugin as described below. Its folder is next to theirs in the ZIP.
3. Pick your **Elevated** theme again under **Settings > Appearance > Theme**: removing `elevated-dark` resets it.

Your choice of send key is kept. `usage-clock-legacy` is not part of this plugin; leave it installed.

If the app is connected to several computers, switch all of them. Until then, a file link may open inside Paseo instead.

## Install (Windows, from the ZIP)

1. On <https://github.com/daniel-kim0630/paseo-kit>, choose **Code > Download ZIP**.
2. Right-click the ZIP, **Extract All**, and pick a folder that can stay where it is. Paseo runs the plugin from this folder.
3. Open folders until you see `index.ts` and `paseo-plugin.json`, then copy the path from the address bar, without quotes. It is often

   ```text
   C:\Users\<you>\paseo-plugins\paseo-kit-main\paseo-kit-main\plugins\desktop-extras-legacy
   ```

4. In Paseo, open **Settings > Plugins** and turn on **Enable plugins**. Plugins are trusted code with access to your computer.
5. Paste the path, leave the plugin ID as `desktop-extras-legacy`, and press **Install directory**.
6. Pick a theme under **Settings > Appearance > Theme**, click a file link in a reply, press ↑ in the empty composer of an agent you have written to, and open **Show edited files (+/− lines)** from the Command Center.

The folder is on the computer the Paseo daemon runs on.

**Update:** replace the files in the same folder with those of a new ZIP and press **Reload** on the plugin in **Settings > Plugins**.

**Remove:** press **Remove** on the plugin. This removes all features; to have only some of them, install the separate plugins instead.

## What to know

- Alt+click only opens documents, media and plain data files. Anything that could run code, including macro-enabled and old binary Office files (`.xlsm`, `.xls`, `.doc`, …), is shown in its folder instead. The list is `DOCUMENTS` in [`server/launch.ts`](server/launch.ts); edit it and press **Reload** to change it.
- File links also work in an app that has the old plugin loader but the interface of 0.12. The separate `finder-links-legacy` does not recognize the links there.
- To change a color, edit `index.ts` and press **Reload**.
- File links and composer keys work in the desktop app and the browser, not in the mobile apps. The edited files are shown there too, but cannot be clicked.

## If something is wrong

Press **Logs** on the plugin in **Settings > Plugins**.

| Problem | Do this |
| --- | --- |
| "Install directory" cannot find the manifest | The path must end in the folder that holds `index.ts`; see step 3. |
| Themes or Command Center items appear twice | One of the separate plugins is still installed. Remove it. |
| Links still open in Paseo | Run **Show workspace folder in the file manager** from the Command Center. If the folder appears, links work until the app restarts. If not, it shows the reason. |
| Edited files says "Counted from the chat" for Claude Code or Codex | The session has no log yet, or it is in another folder. Set `CLAUDE_CONFIG_DIR` or `CODEX_HOME` for the Paseo daemon if you use one. |
| Enter still sends | Choose **Composer: send with Ctrl+Enter** in the Command Center. If it is not there, the plugin is not running. |

## Develop

| Path | From |
| --- | --- |
| `index.ts` | The themes of `elevated-dark`, and all registrations |
| `client/links/`, `server/`, `shared/`, `contracts.shared.ts`, `main.server.ts` | `finder-links-legacy` |
| `client/composer/` | `composer-keys-legacy` |
| `server/edits/log-file.ts` | `usage-clock-legacy` |
| `client/edits/`, the rest of `server/edits/`, `edits.*.ts` | Only here |

A plugin folder must work on its own, so the code is copied. `test/plugin.test.ts` fails when a copy and its original differ in more than the listed places: make a fix in both.

```bash
npm install
npm run typecheck
npm test
# macOS: installs the plugin in a real daemon with a temporary home, then clicks links, types and opens
# the edited files in that release's web app in Chrome. A script plays the agent, and nothing is really opened. Releases
# from 0.8 on refuse the plugin; there, only its app half is put into the page.
npm install --prefix /tmp/paseo-0.5.0 @getpaseo/server@0.5.0 playwright-core
npm run verify:host -- /tmp/paseo-0.5.0
```

There must be no runtime npm dependencies, because a ZIP has no `node_modules`.

## Credits

The idea of the file links, and the way to recognize them in replies, come from [`paseo-finder-links`](https://github.com/themattvision/paseo-finder-links) by Matteo Zampieri ([MIT](LICENSE.paseo-finder-links)). The rules for ↑ and ↓ are those of Paseo 0.14 ([Apache-2.0](https://github.com/getpaseo/paseo/blob/v0.14.0/packages/app/src/composer/recall.ts)).
