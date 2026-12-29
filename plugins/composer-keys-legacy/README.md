# composer-keys-legacy

Two composer features of Paseo 0.14 for **Paseo apps that still have the 0.5 to 0.7 plugin loader**, whatever version number they show: send with **Ctrl+Enter**, and get sent messages back with **↑** and **↓**. It installs from a GitHub ZIP with the app's **Install directory** button: no git, npm or `paseo` command needed. It uses no tokens.

| Key in the composer | Result |
| --- | --- |
| **Enter** | New line |
| **Ctrl+Enter** (or Cmd+Enter on a Mac) | Send |
| Shift+Enter | New line, as before |
| **↑** in an empty composer | Your last message to this agent; again for older ones |
| **↓** | Newer ones, then an empty composer |

- With a list of commands (`/`) or files (`@`) open, Enter and Ctrl+Enter pick from the list, as before.
- In a message of several lines, ↑ and ↓ move between the lines first. Once you edit a recalled message, they only move the caret. Ctrl+Z brings back a draft you deleted before pressing ↑.
- Ctrl+Enter does what the Send button does. While the agent works, that is the choice under **Settings > General > Default send**. The hint there still describes Paseo's own keys: its Ctrl+Enter, which does the other thing (usually queue), is not available in this mode.
- Korean input: Ctrl+Enter also sends when the last syllable is still underlined, once, with that syllable.

**To send with Enter again**, open the Command Center (Ctrl+K, Cmd+K on a Mac) and choose **Composer: send with Enter**. ↑ and ↓ keep working. **Composer: send with Ctrl+Enter** switches back. The app remembers the choice.

Paseo 0.8 and later refuse this plugin because of its `index.ts`. From 0.14 on, use **Settings > General > Send shortcut**; ↑ and ↓ are built in.

## Install (Windows, from the ZIP)

1. On <https://github.com/daniel-kim0630/paseo-kit>, choose **Code > Download ZIP**.
2. Right-click the ZIP, **Extract All**, and pick a folder that can stay where it is. Paseo loads the plugin from this folder.
3. Open folders until you see `index.ts` and `paseo-plugin.json`, then copy the path from the address bar, without quotes. It is often

   ```text
   C:\Users\<you>\paseo-plugins\paseo-kit-main\paseo-kit-main\plugins\composer-keys-legacy
   ```

4. In Paseo, open **Settings > Plugins** and turn on **Enable plugins**. Plugins are trusted code with access to your computer.
5. Paste the path, leave the plugin ID as `composer-keys-legacy`, and press **Install directory**.
6. Press ↑ in the empty composer of an agent you have written to.

The folder is on the computer the Paseo daemon runs on.

**Update:** replace the files in the same folder with those of a new ZIP and press **Reload** on the plugin in **Settings > Plugins**.

**Remove:** press **Remove** on the plugin.

## Limits

- The tooltip of the Send button still says Enter.
- ↑ knows the messages loaded in the chat. For older ones, scroll up in the chat first. Queued messages are not among them.
- In a very narrow window Paseo does not send with any key, and neither does Ctrl+Enter, except for a recalled message.
- Desktop app and browser only, not the mobile apps.

## If something is wrong

| Problem | Do this |
| --- | --- |
| "Install directory" cannot find the manifest | The path must end in the folder that holds `index.ts`; see step 3. |
| Enter still sends | Choose **Composer: send with Ctrl+Enter** in the Command Center. If it is not there, the plugin is not running: see **Settings > Plugins**. |
| ↑ does nothing in an empty composer | If the chat shows messages of yours, this app differs from the official 0.5 to 0.7. Ctrl+Enter does not depend on this. |

## How it works

`index.ts` runs when the app loads and listens for keys before the composer does. There is no daemon half.

- **Enter** is passed on to Paseo as Shift+Enter and **Ctrl+Enter** as Enter, so lists, attachments, queueing and slash commands work as they always did.
- **The sent messages** are read from the React components of the open chat, because 0.5 to 0.7 have no API for them. The same goes for sending a recalled `/command`, which must not pick from the list it opens. This is not an official API; if it is missing, ↑ only moves the caret.
- The rules for ↑ and ↓ are those of Paseo 0.14 ([Apache-2.0](https://github.com/getpaseo/paseo/blob/v0.14.0/packages/app/src/composer/recall.ts)).

Nothing is stored except the choice of the send key, in the app's local storage.

## Develop

```bash
npm install
npm run typecheck
npm test
# Installs the plugin in a real daemon with a temporary home and types in that release's web app
# in Chrome, with a script as the agent:
npm install --prefix /tmp/paseo-0.5.0 @getpaseo/server@0.5.0 playwright-core
npm run verify:host -- /tmp/paseo-0.5.0
```

There must be no runtime npm dependencies, because a ZIP has no `node_modules`.
