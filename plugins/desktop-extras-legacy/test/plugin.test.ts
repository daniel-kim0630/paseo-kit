// What only the combined plugin has to get right. The features have their own test files.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { APP_MODULES, compile, PLUGIN_DIR, start } from "./legacy-host";

const read = async (...names: string[]) =>
  (await readFile(path.join(PLUGIN_DIR, ...names), "utf8")).replaceAll("\r\n", "\n");

test("the manifest and package are what the old loader accepts from a ZIP", async () => {
  assert.deepEqual(JSON.parse(await read("paseo-plugin.json")), { id: "desktop-extras-legacy" });
  assert.equal(JSON.parse(await read("package.json")).dependencies, undefined);
});

for (const release of ["0.5", "0.7"] as const) {
  test(`${release}: registers everything the three plugins did and the panel, and removes it again`, async (t) => {
    const listening: string[] = [];
    Object.assign(globalThis, {
      document: {
        addEventListener: (type: string) => listening.push(type),
        removeEventListener: (type: string) => listening.splice(listening.indexOf(type), 1),
      },
    });
    t.after(() => Reflect.deleteProperty(globalThis, "document"));
    const registered: string[] = [];
    const add = ({ id }: { id: string }) => registered.push(id);
    const cleanup = start(await compile("client", release), APP_MODULES, {
      addTheme: add,
      addCommandCenterItem: add,
      addWorkspacePanel: add,
      ...(release === "0.7" ? { addClientSide: () => registered.push("client side") } : {}),
    });
    assert.deepEqual(registered, [
      "emerald",
      "azure",
      "contrast",
      "show-workspace",
      ...(release === "0.7" ? ["client side"] : []),
      "send-with-ctrl-enter",
      "send-with-enter",
      "edits",
      "show-edits",
    ]);
    assert.ok(listening.includes("click") && listening.includes("keydown"));
    cleanup();
    assert.deepEqual(listening, []);
  });
}

// The code is copied, because a plugin folder must work on its own. A fix in one place belongs in
// the other too; the replacements below are the only intended differences.
test("the copied code matches the separate plugins", async () => {
  const same = async (
    plugin: string,
    original: string,
    copy = original,
    changes: [string, string][] = [],
  ) => {
    let expected = await read("..", plugin, original);
    for (const [from, to] of changes) {
      assert.ok(expected.includes(from), `${plugin}/${original} no longer has: ${from}`);
      expected = expected.replace(from, () => to);
    }
    assert.equal(await read(copy), expected, `${copy} differs from ${plugin}/${original}`);
  };
  const links = "finder-links-legacy";
  for (const file of [
    "contracts.shared.ts",
    "main.server.ts",
    "server/launch.ts",
    "server/locate.ts",
    "shared/href.ts",
    "LICENSE.paseo-finder-links",
  ]) {
    await same(links, file);
  }
  await same(links, "client/web.ts", "client/links/web.ts", [
    ['"../contracts.shared"', '"../../contracts.shared"'],
    ['"../shared/href"', '"../../shared/href"'],
    [`PLUGIN_ID = "${links}"`, 'PLUGIN_ID = "desktop-extras-legacy"'],
    [
      "several hosts load, so that they do not take each\n// other's clicks.",
      `several hosts load, and with the separate\n// ${links}, so that they do not take each other's clicks.`,
    ],
    ["Symbol.for(`${PLUGIN_ID}.replaying`)", `Symbol.for("${links}.replaying")`],
    // Require the assistant-message container across 0.5 through 0.12 so styled links outside
    // replies are never intercepted and 0.12 links without `display: contents` still match.
    [
      `  // Paseo gives this style to the links of assistant messages and to no others.
  if (!/display:\\s*contents/i.test(anchor?.getAttribute("style") ?? "")) return;
`,
      `  // Require the assistant-message container (present in Paseo 0.5 through 0.12) so links outside
  // replies are never intercepted even if they share a style.
  if (!anchor?.closest('[data-testid="assistant-message"]')) return;
`,
    ],
  ]);

  const keys = "composer-keys-legacy";
  for (const file of ["keys", "recall", "tree"]) {
    await same(keys, `client/${file}.ts`, `client/composer/${file}.ts`);
  }
  await same(keys, "client/web.ts", "client/composer/web.ts", [
    [
      `const PLUGIN_ID = "${keys}";`,
      `// The name of the separate plugin, on purpose: its choice of send key carries over, and if another
// host still has it, only one of the two acts on a key.
const PLUGIN_ID = "${keys}";`,
    ],
  ]);

  await same("usage-clock-legacy", "server/log-file.ts", "server/edits/log-file.ts");

  const themes = (source: string) => source.match(/ {2}plugin\.addTheme\(\{.*?\n {2}\}\);/gs);
  assert.equal(themes(await read("index.ts"))?.length, 3);
  assert.deepEqual(themes(await read("index.ts")), themes(await read("..", "elevated-dark", "index.ts")));
});
