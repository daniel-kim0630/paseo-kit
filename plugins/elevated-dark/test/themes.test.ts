import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import type { PluginContext, PluginThemeContribution } from "@getpaseo/plugin";
import contribute from "../index.ts";

const themes: PluginThemeContribution[] = [];
const cleanup = contribute({
  addTheme: (theme: PluginThemeContribution) => themes.push(theme),
} as unknown as PluginContext);

function luminance(hex: string): number {
  const [r = 0, g = 0, b = 0] = [1, 3, 5].map((at) => {
    const value = Number.parseInt(hex.slice(at, at + 2), 16) / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string): number {
  const [dark = 0, light = 0] = [luminance(a), luminance(b)].sort((x, y) => x - y);
  return (light + 0.05) / (dark + 0.05);
}

test("the manifest and package are what the old loader accepts from a ZIP", async () => {
  const json = async (name: string) =>
    JSON.parse(await readFile(new URL(`../${name}`, import.meta.url), "utf8"));
  assert.deepEqual(await json("paseo-plugin.json"), { id: "elevated-dark" });
  assert.equal((await json("package.json")).dependencies, undefined);
});

test("registers three distinct themes and a cleanup", () => {
  assert.deepEqual(
    themes.map(({ id }) => id),
    ["emerald", "azure", "contrast"],
  );
  assert.equal(new Set(themes.map(({ name }) => name)).size, 3);
  assert.equal(typeof cleanup, "function");
});

for (const { name, appearance, colors } of themes) {
  const { background, raised, control, border, ring, mutedForeground, foreground, accent } = colors;
  const atLeast = (minimum: number, pairs: Record<string, [string, string]>) => {
    for (const [what, [a, b]] of Object.entries(pairs)) {
      const ratio = contrast(a, b);
      assert.ok(ratio >= minimum, `${what}: ${ratio.toFixed(2)}, needs ${minimum}`);
    }
  };

  test(`${name}: only has colors the app's strict schema takes`, () => {
    assert.equal(appearance, "dark");
    assert.deepEqual(Object.keys(colors).sort(), [
      "accent",
      "background",
      "border",
      "control",
      "foreground",
      "mutedForeground",
      "raised",
      "ring",
    ]);
    for (const color of Object.values(colors)) assert.match(color, /^#[0-9a-f]{6}$/);
  });

  test(`${name}: every surface stands off the one below it`, () => {
    // Paseo 0.7's own dark theme has 1.07, 1.12, 1.01 and 1.13, which is why it looks flat.
    atLeast(1.2, { "card on background": [raised, background], "menu on card": [control, raised] });
    atLeast(1.3, { "outline on menu": [border, control] });
    atLeast(1.5, { "outline on card": [border, raised] });
  });

  test(`${name}: text is readable on every surface it lands on`, () => {
    assert.ok(accent);
    atLeast(7, {
      "text on background": [foreground, background],
      "text on card": [foreground, raised],
      "text on menu": [foreground, control],
      "text on message bubble": [foreground, border],
      "muted text on card": [mutedForeground, raised],
      "label on accent button": [background, accent],
    });
    atLeast(4.5, {
      "muted text on badge": [mutedForeground, border],
      "placeholder in composer": [ring, raised],
      "faint text on menu": [ring, control],
      "link on card": [accent, raised],
      "link on menu": [accent, control],
    });
    atLeast(3, { "faint icon on badge": [ring, border] });
    // The app fixes these colors, so a lighter outline makes them harder to read on badges.
    atLeast(3.2, {
      "success on badge": ["#6cb17b", border],
      "warning on badge": ["#c09664", border],
      "danger on badge": ["#d8847b", border],
    });
  });
}
