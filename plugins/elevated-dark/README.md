# elevated-dark

Three high-contrast dark themes for **Paseo apps that still have the 0.5 to 0.7 plugin loader**: a near-black background, cards and menus that visibly sit above it, outlines you can see, and a vivid accent. It installs from a GitHub ZIP with the app's **Install directory** button: no git, npm or `paseo` command needed.

![Elevated Emerald in Paseo 0.7](assets/screenshot.png)

| Theme | Look |
| --- | --- |
| **Elevated Emerald** | Cool slate with a green accent |
| **Elevated Azure** | Navy slate with a blue accent |
| **Elevated Contrast** | Black background, white text, bright mint accent |

Paseo 0.8 and later refuse this plugin because of its `index.ts`.

## Install (Windows, from the ZIP)

1. On <https://github.com/daniel-kim0630/paseo-kit>, choose **Code > Download ZIP**.
2. Right-click the ZIP, **Extract All**, and pick a folder that can stay where it is. Paseo loads the plugin from this folder.
3. Open folders until you see `index.ts` and `paseo-plugin.json`, then copy the path from the address bar, without quotes. It is often

   ```text
   C:\Users\<you>\paseo-plugins\paseo-kit-main\paseo-kit-main\plugins\elevated-dark
   ```

4. In Paseo, open **Settings > Plugins** and turn on **Enable plugins**. Plugins are trusted code with access to your computer.
5. Paste the path, leave the plugin ID as `elevated-dark`, and press **Install directory**.
6. Open **Settings > Appearance > Theme** and pick an **Elevated** theme at the bottom of the list.

The folder is on the computer the Paseo daemon runs on.

**Update:** replace the files in the same folder with those of a new ZIP and press **Reload** on the plugin in **Settings > Plugins**.

**Remove:** press **Remove** on the plugin. Paseo goes back to its default theme.

## Limits

These loaders take eight colors per theme and derive the rest, so a theme cannot change:

- status, diff, syntax and ANSI terminal colors, fonts, spacing or shadows (because Paseo fixes its status colors and shares the outline/border tone with badge backgrounds, small status-badge text sits around 3.2–3.6:1 contrast rather than 4.5:1);
- the sidebar apart from the chat: both use the background color, with an outline between them;
- the dot in the theme list, which shows the background color. All three look nearly black there; go by the name.

## Change a color

Edit `index.ts` in the folder and press **Reload**. The comment at its top says what each color is used for. Use `#rrggbb` values.

## Develop

```bash
npm install
npm run typecheck
npm test                 # includes contrast checks for every theme
# Installs the plugin in a real daemon with a temporary home:
npm install --prefix /tmp/paseo-0.7.0 @getpaseo/server@0.7.0
npm run verify:host -- /tmp/paseo-0.7.0
# The same, and serves that release's web app to look at the themes:
KEEP_OPEN=1 npm run verify:host -- /tmp/paseo-0.7.0
```

There must be no runtime npm dependencies, because a ZIP has no `node_modules`.
