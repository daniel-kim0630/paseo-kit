import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { posix, win32 } from "node:path";
import { decode } from "../shared/href";

export type Platform = "win32" | "darwin";
export interface Target {
  path: string;
  isDirectory: boolean;
}

function withoutFileScheme(text: string, platform: Platform): string {
  const match = /^file:(?:[\\/]{2}([^\\/]*))?([\\/].*)?$/is.exec(text);
  if (!match) return text;
  const [, host = "", path = ""] = match;
  if (!host || host.toLowerCase() === "localhost") {
    // Explicit `file:////server/share` UNC form (not a protocol-relative web URL).
    if (!host && /^\/\/[^./?]/.test(path)) {
      return platform === "win32" ? `\\\\${path.slice(2)}` : "";
    }
    return path;
  }
  if (/^[a-z]:$/i.test(host)) return host + path;
  return platform === "win32" ? `\\\\${host}${path}` : "";
}

const WINDOWS_RESERVED_NAME = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i;

/** Windows paths that are not a plain file or folder, or that reach further than they look. */
function isUnsafeWindowsPath(path: string): boolean {
  if (
    // Control characters and characters no file name has; `:` would be an alternate data stream.
    /[\u0000-\u001f"<>|?*]/.test(path) ||
    path.slice(2).includes(":") ||
    // Device paths (\\?\, \\.\) and WebDAV over the internet (\\host@SSL\, \\host\DavWWWRoot\).
    /^\\\\(?:[.?]\\|[^\\]*@|[^\\]+\\davwwwroot(?:\\|$))/i.test(path)
  ) {
    return true;
  }
  // Strip drive root (`C:\`) or UNC server prefix (`\\server\`) so share and path segments are all checked.
  const withoutRoot = path.startsWith("\\\\")
    ? path.replace(/^\\\\[^\\]+\\?/, "")
    : path.replace(/^[a-z]:\\?/i, "");
  for (const segment of withoutRoot.split("\\")) {
    if (!segment) continue;
    // Trailing dots or spaces are silently stripped by Win32 and can disguise extensions or names.
    if (/[ .]$/.test(segment) || WINDOWS_RESERVED_NAME.test(segment)) return true;
  }
  return false;
}

/** Every path a link can mean, most literal first. */
export function candidates(
  href: string,
  base: string | undefined,
  platform: Platform,
  home: string,
): string[] {
  const { isAbsolute, resolve } = platform === "win32" ? win32 : posix;
  const raw = href.trim();
  if (!raw) return [];
  // Do not silently rewrite a trailing-space Windows path (`C:/work/a.txt `) to a different file.
  if (platform === "win32" && /\s$/.test(href)) return [];
  const decodedRaw = decode(raw);
  // Protocol-relative URLs (`//example.org/...`) are web links, not local UNC paths.
  if (decodedRaw.startsWith("//") || raw.startsWith("//")) return [];
  // Checked before a `?` is cut off, which would hide it.
  const isDevicePath = /^[\\/]{2}[.?][\\/]/.test(withoutFileScheme(decodedRaw, platform));
  if (platform === "win32" && isDevicePath) return [];
  const paths: string[] = [];
  const add = (path: string) => {
    if (!isAbsolute(path) && !base) return;
    let full = resolve(base ?? "", path);
    if (platform === "win32") {
      // `resolve` ends a share's root with a backslash, which would escape a closing quote.
      if (full.startsWith("\\\\")) full = full.replace(/\\+$/, "");
      if (isUnsafeWindowsPath(full)) return;
    }
    if (!paths.includes(full)) paths.push(full);
  };

  // A name can contain `#`, `?` and `%`, so the whole text comes before the part a URL would use.
  for (const text of [decodedRaw, decode(raw.replace(/[?#].*$/s, "")), raw]) {
    if (!/^file:/i.test(text) && text.startsWith("//")) continue;
    const path = withoutFileScheme(text, platform);
    if (!path) continue;
    if (/^~(?:[\\/]|$)/.test(path)) {
      add(home + path.slice(1));
    } else if (platform === "win32" && /^[\\/][a-z]:/i.test(path)) {
      add(path.slice(1)); // file:///C:/work
    } else {
      // Git Bash, which Claude Code uses on Windows, writes C:\work as /c/work; prefer it over
      // resolving `/c/...` against another drive's workspace root.
      const drive = platform === "win32" ? /^\/([a-z])(\/.*)?$/i.exec(path) : null;
      if (drive) add(`${drive[1]?.toUpperCase()}:${drive[2] ?? "/"}`);
      add(path);
      if (platform !== "win32") continue;
      // Markdown reads the `\\` of \\server\share as one escaped backslash.
      if (/^\\[^\\/]+[\\/]/.test(path)) add(`\\${path}`);
    }
  }
  return paths;
}

const MISSING = new Set(["ENOENT", "ENOTDIR", "ENAMETOOLONG", "ERR_INVALID_ARG_VALUE"]);

export async function locate(
  href: string,
  base: string | undefined,
  platform: Platform,
): Promise<Target | null> {
  for (const path of candidates(href, base, platform, homedir())) {
    try {
      return { path, isDirectory: (await stat(path)).isDirectory() };
    } catch (error) {
      if (!MISSING.has((error as NodeJS.ErrnoException).code ?? "")) throw error;
    }
  }
  return null;
}
