// A stand-in for the plugin loader of Paseo 0.5 to 0.7, written from its observed behavior:
// - `index.ts` is bundled twice, to CommonJS, with only the host's modules left as imports;
// - each time, `plugin.<registration>()` statements of the other side are cut out, and so are
//   imports of `*.client` or `*.server` files of the other side;
// - the daemon calls the result with `{ handle }` only, the app with its `add…` functions.
// `npm run verify:host` checks the same against real releases.
import { parse } from "@babel/parser";
import { build } from "esbuild";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as React from "react";
import * as jsxRuntime from "react/jsx-runtime";
import * as zod from "zod";

export const PLUGIN_DIR = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
export type Release = "0.5" | "0.7";
type Side = "client" | "server";

const HOST_MODULES: Record<Side, string[]> = {
  client: [
    "react",
    "react/jsx-runtime",
    "react-native",
    "@getpaseo/plugin",
    "@getpaseo/plugin/server",
    "@tanstack/react-query",
    "zod",
  ],
  server: ["@getpaseo/plugin", "@getpaseo/plugin/server", "zod"],
};

const APP_ONLY = [
  "addSurface",
  "addSidebarItem",
  "addWorkspacePanel",
  "addCommandCenterItem",
  "addAttachmentSource",
  "addTheme",
];
const cutFor = (side: Side, release: Release) =>
  side === "client" ? ["handle"] : release === "0.7" ? [...APP_ONLY, "addClientSide"] : APP_ONLY;

interface Node {
  type: string;
  start: number;
  end: number;
  [key: string]: unknown;
}

function cut(source: string, side: Side, release: Release): string {
  const names = new Set(cutFor(side, release));
  const otherSide = side === "client" ? /\.server$/ : /\.client$/;
  const cuts: Node[] = [];
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) return value.forEach(visit);
    if (typeof value !== "object" || value === null) return;
    const node = value as Node;
    if (node.type === "ImportDeclaration") {
      if (otherSide.test((node.source as { value: string }).value)) cuts.push(node);
      return;
    }
    if (node.type === "ExpressionStatement") {
      const call = node.expression as { type: string; callee?: Record<string, { name?: string }> };
      if (call.type === "CallExpression" && call.callee?.object?.name === "plugin") {
        if (names.has(call.callee.property?.name ?? "")) cuts.push(node);
        return;
      }
    }
    for (const [key, child] of Object.entries(node)) if (key !== "loc") visit(child);
  };
  visit(parse(source, { sourceType: "module", plugins: ["typescript"] }).program.body);
  let result = source;
  for (const { start, end } of cuts.sort((a, b) => b.start - a.start)) {
    result = result.slice(0, start) + result.slice(end);
  }
  return result;
}

export async function compile(
  side: Side,
  release: Release,
  directory = PLUGIN_DIR,
): Promise<string> {
  const { outputFiles } = await build({
    entryPoints: [path.join(directory, "index.ts")],
    bundle: true,
    write: false,
    format: "cjs",
    platform: side === "server" ? "node" : "browser",
    target: side === "server" ? "node20" : "es2020",
    jsx: "automatic",
    external: HOST_MODULES[side],
    logLevel: "silent",
    plugins: [
      {
        name: "legacy-entry",
        setup(host) {
          host.onLoad({ filter: /[\\/]index\.ts$/ }, async ({ path: file }) =>
            path.dirname(file) === directory
              ? { contents: cut(await readFile(file, "utf8"), side, release), loader: "ts" }
              : null,
          );
        },
      },
    ],
  });
  return outputFiles[0]?.text ?? "";
}

const defineRpc = (contract: unknown) => contract;

/** What the host gives the app bundle of this plugin. */
export const APP_MODULES = {
  react: React,
  "react/jsx-runtime": jsxRuntime,
  "react-native": { View: "View", Text: "Text", ScrollView: "ScrollView", Pressable: "Pressable" },
  "@getpaseo/plugin": { defineRpc },
  "@getpaseo/plugin/server": { defineRpc },
  zod,
};

/** Runs a bundle as the host does and returns the plugin's cleanup. */
export function start(
  bundle: string,
  modules: Record<string, unknown>,
  context: Record<string, unknown>,
): () => unknown {
  const module = { exports: {} as { default?: (context: unknown) => () => unknown } };
  const require = (name: string) => {
    if (Object.hasOwn(modules, name)) return modules[name];
    throw new Error(`Module "${name}" is not available`);
  };
  new Function("require", "module", "exports", bundle)(require, module, module.exports);
  const cleanup = module.exports.default?.(context);
  if (typeof cleanup !== "function") throw new Error("The plugin must return a cleanup function");
  return cleanup;
}
