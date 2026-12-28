# finder-links-legacy

Click a file link in an agent's reply to see the file in **File Explorer** or **Finder**; hold **Alt** to open it in its own app, such as Excel. For **Paseo apps that still have the 0.5 to 0.7 plugin loader**. It installs from a GitHub ZIP with the app's **Install directory** button: no git, npm or `paseo` command needed. It uses no tokens.

| Click on a link in a reply | Result |
| --- | --- |
| File | Selected in its folder |
| Folder | Opened in File Explorer; selected in Finder |
| **Alt**+click (Option on a Mac), file | Opened in its default app |
| **Alt**+click, folder | Opened |
| Web, mail and other links; `src/app.ts:42`, `#L42`, `(42)`, `line 42` | As without the plugin |
| Any link with Ctrl, Shift or Cmd | As without the plugin |

Paseo 0.8 and later refuse this plugin because of its `index.ts`. There, use [`paseo-finder-links`](https://github.com/themattvision/paseo-finder-links).

## Install (Windows, from the ZIP)

1. On <https://github.com/daniel-kim0630/paseo-kit>, choose **Code > Download ZIP**.
2. Right-click the ZIP, **Extract All**, and pick a folder that can stay where it is. Paseo runs the plugin from this folder.
3. Open folders until you see `index.ts` and `paseo-plugin.json`, then copy the path from the address bar, without quotes. It is often

   ```text
   C:\Users\<you>\paseo-plugins\paseo-kit-main\paseo-kit-main\plugins\finder-links-legacy
   ```

4. In Paseo, open **Settings > Plugins** and turn on **Enable plugins**. Plugins are trusted code with access to your computer.
5. Paste the path, leave the plugin ID as `finder-links-legacy`, and press **Install directory**.
6. Click a file link in any reply.

**Update:** replace the files in the same folder with those of a new ZIP and press **Reload** on the plugin in **Settings > Plugins**.

**Remove:** press **Remove** on the plugin.

## Which paths work

- Relative to the agent's folder, `~`, `C:\…`, `C:/…`, `/c/…` (Git Bash), `\\server\share\…`, `file:///C:/…` and `file://server/share/…`, with spaces or `%20`.
- A name that is not at that place, such as `report.md` for `docs/report.md`, is searched for in the workspace, as Paseo does.
- Paseo decides what becomes a link. Text in backticks is one only if it has no spaces and is an absolute path or has an extension Paseo knows, which `.xlsx` is not. If a file is not clickable, ask the agent for a Markdown link: `[report](<C:/work/Q4 report.xlsx>)`. Forward slashes are safest, because Markdown drops some backslashes.

## What Alt+click does not open

An agent wrote the link, so a click must not run anything. Only documents, spreadsheets, PDFs, images, audio, video, web pages, plain data files and ZIPs are opened. Everything else, such as `.exe`, `.bat`, `.ps1`, `.py`, `.js`, `.lnk`, macOS apps and files without an extension, is shown in its folder instead, with a message. The list is `DOCUMENTS` in [`server/launch.ts`](server/launch.ts); edit it and press **Reload** to change it.

Macro-enabled and legacy binary Office files (`.xlsm`, `.xlsb`, `.docm`, `.pptm`, `.xls`, `.doc`, `.ppt`) are shown in their folder instead of opened by default. Edit `DOCUMENTS` in [`server/launch.ts`](server/launch.ts) and press **Reload** if you want to allow them.

Paths go to `explorer.exe` or `/usr/bin/open` directly, never through a shell. Protocol-relative web URLs (`//example.org/...`), Windows device paths, reserved device names (`CON`, `NUL`, …), trailing dots/spaces, alternate data streams and WebDAV addresses (`\\host@SSL\…`, `\\host\DavWWWRoot\…`) are refused. A link to `\\server\share` contacts that server with your Windows sign-in, like typing it in File Explorer: look at the path in the tooltip first if you do not know the server.

## Limits

- Files open on the computer the Paseo daemon runs on. A daemon on Linux or in WSL leaves every click to Paseo.
- Desktop app and browser only, not the mobile apps.
- Windows may open File Explorer behind Paseo.
- Explorer reports failure even when it worked, so the plugin cannot tell when it did not.

## If something is wrong

Press **Logs** on the plugin in **Settings > Plugins**.

| Problem | Do this |
| --- | --- |
| "Install directory" cannot find the manifest | The path must end in the folder that holds `index.ts`; see step 3. |
| Links still open in Paseo | Run **Show workspace folder in the file manager** from the Command Center. If the folder appears, links work until the app restarts; this app differs from the official 0.5 to 0.7. If not, it shows the reason. |
| "File not found" | The message has the path as the agent wrote it. |

## How it works

`index.ts` runs when the app loads and listens for clicks. The daemon half finds the path and starts the file manager.

Only loader 0.7 gives a plugin a connection to its daemon at that point (`addClientSide`); 0.5 and 0.6 do so only inside a plugin's own views and commands. So the plugin takes the connection, the agent's folder and the message pop-ups from the React component around the clicked message, which is the same in all of 0.5 to 0.7. This is not an official API. If it is missing, the plugin leaves clicks to Paseo until that host's connection is matched to the page's host (either via `host.id` from `addClientSide` or by running the Command Center item above on that host).

## Develop

```bash
npm install
npm run typecheck
npm test
# macOS: installs the plugin in a real daemon with a temporary home and clicks links in that
# release's web app in Chrome. A script plays the agent, and nothing is really opened.
npm install --prefix /tmp/paseo-0.5.0 @getpaseo/server@0.5.0 playwright-core
npm run verify:host -- /tmp/paseo-0.5.0
```

There must be no runtime npm dependencies, because a ZIP has no `node_modules`.

## Credits

The idea, and the way to recognize file links in replies, come from [`paseo-finder-links`](https://github.com/themattvision/paseo-finder-links) by Matteo Zampieri ([MIT](LICENSE.paseo-finder-links)).
