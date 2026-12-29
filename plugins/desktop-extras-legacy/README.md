# desktop-extras-legacy

[`elevated-dark`](../elevated-dark), [`finder-links-legacy`](../finder-links-legacy) and [`composer-keys-legacy`](../composer-keys-legacy) in **one plugin**, for **Paseo apps that still have the 0.5 to 0.7 plugin loader**, whatever version number they show. Paseo runs a separate Node process for every plugin, so this one needs one process instead of three. It installs from a GitHub ZIP with the app's **Install directory** button: no git, npm or `paseo` command needed. It uses no tokens.

| Feature | What you get | Details |
| --- | --- | --- |
| Themes | **Elevated Emerald**, **Azure** and **Contrast** in **Settings > Appearance > Theme** | [elevated-dark](../elevated-dark/README.md) |
| File links | Click a file link in a reply to show it in File Explorer or Finder; **Alt**+click (Option on a Mac) opens it in its default app | [finder-links-legacy](../finder-links-legacy/README.md#which-paths-work) |
| Composer | **Ctrl+Enter** (Cmd+Enter) sends and **Enter** adds a line; **↑** and **↓** in an empty composer bring back sent messages. Works with Korean input | [composer-keys-legacy](../composer-keys-legacy/README.md) |

To send with Enter again, open the Command Center (Ctrl+K, Cmd+K on a Mac) and choose **Composer: send with Enter**.

Paseo 0.8 and later refuse this plugin because of its `index.ts`.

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
6. Pick a theme under **Settings > Appearance > Theme**, click a file link in a reply, and press ↑ in the empty composer of an agent you have written to.

The folder is on the computer the Paseo daemon runs on.

**Update:** replace the files in the same folder with those of a new ZIP and press **Reload** on the plugin in **Settings > Plugins**.

**Remove:** press **Remove** on the plugin. This removes all three features; to have only some of them, install the separate plugins instead.

## What to know

- Alt+click only opens documents, media and plain data files. Anything that could run code, including macro-enabled and old binary Office files (`.xlsm`, `.xls`, `.doc`, …), is shown in its folder instead. The list is `DOCUMENTS` in [`server/launch.ts`](server/launch.ts); edit it and press **Reload** to change it.
- File links also work in an app that has the old plugin loader but the interface of 0.12. The separate `finder-links-legacy` does not recognize the links there.
- To change a color, edit `index.ts` and press **Reload**.
- File links and composer keys work in the desktop app and the browser, not in the mobile apps.

## If something is wrong

Press **Logs** on the plugin in **Settings > Plugins**.

| Problem | Do this |
| --- | --- |
| "Install directory" cannot find the manifest | The path must end in the folder that holds `index.ts`; see step 3. |
| Themes or Command Center items appear twice | One of the separate plugins is still installed. Remove it. |
| Links still open in Paseo | Run **Show workspace folder in the file manager** from the Command Center. If the folder appears, links work until the app restarts. If not, it shows the reason. |
| Enter still sends | Choose **Composer: send with Ctrl+Enter** in the Command Center. If it is not there, the plugin is not running. |

## Develop

| Path | From |
| --- | --- |
| `index.ts` | The themes of `elevated-dark`, and all registrations |
| `client/links/`, `server/`, `shared/`, `contracts.shared.ts`, `main.server.ts` | `finder-links-legacy` |
| `client/composer/` | `composer-keys-legacy` |

A plugin folder must work on its own, so the code is copied. `test/plugin.test.ts` fails when a copy and its original differ in more than the listed places: make a fix in both.

```bash
npm install
npm run typecheck
npm test
# macOS: installs the plugin in a real daemon with a temporary home, then clicks links and types in
# that release's web app in Chrome. A script plays the agent, and nothing is really opened. Releases
# from 0.8 on refuse the plugin; there, only its app half is put into the page.
npm install --prefix /tmp/paseo-0.5.0 @getpaseo/server@0.5.0 playwright-core
npm run verify:host -- /tmp/paseo-0.5.0
```

There must be no runtime npm dependencies, because a ZIP has no `node_modules`.

## Credits

The idea of the file links, and the way to recognize them in replies, come from [`paseo-finder-links`](https://github.com/themattvision/paseo-finder-links) by Matteo Zampieri ([MIT](LICENSE.paseo-finder-links)). The rules for ↑ and ↓ are those of Paseo 0.14 ([Apache-2.0](https://github.com/getpaseo/paseo/blob/v0.14.0/packages/app/src/composer/recall.ts)).
