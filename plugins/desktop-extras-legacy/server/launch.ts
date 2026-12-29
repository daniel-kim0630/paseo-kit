import { spawn } from "node:child_process";
import { access, lstat, realpath } from "node:fs/promises";
import { posix, win32 } from "node:path";
import type { Platform, Target } from "./locate";

export type Action = "reveal" | "open";

// An agent wrote the link, so a click must not run anything. Opening is limited to macro-free
// document, media and data types whose default app shows them. Macro-enabled and legacy binary
// Office files (.xlsm, .xlsb, .docm, .pptm, .xls, .doc, .ppt) and scripts are left out and
// revealed in their folder instead.
const DOCUMENTS = new Set(
  `pdf txt text log md markdown rst tex rtf csv tsv
   xlsx xltx ods docx dotx odt pptx ppsx potx odp
   vsdx one msg eml ics pbix pages numbers epub
   png jpg jpeg jfif gif bmp tif tiff webp avif heic heif ico svg psd ai drawio
   mp3 wav m4a aac flac ogg opus aiff mp4 m4v mov avi mkv webm wmv
   html htm json jsonl ndjson json5 yaml yml toml xml ini cfg conf css scss less sql
   diff patch ipynb parquet db sqlite sqlite3 zip 7z`.split(/\s+/),
);

// macOS bundle extensions that launch code or installers when passed to `open`.
const MACOS_BUNDLES = new Set(
  `app appex action bundle framework kext mpkg osax pkg plugin prefpane qlgenerator
   saver service systemextension wdgt workflow xpc terminal`.split(/\s+/),
);

function extension(path: string, platform: Platform): string {
  return (platform === "win32" ? win32 : posix).extname(path).slice(1).toLowerCase();
}

async function exists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function isMacBundle(dirPath: string, realDir: string): Promise<boolean> {
  if (
    MACOS_BUNDLES.has(extension(dirPath, "darwin")) ||
    MACOS_BUNDLES.has(extension(realDir, "darwin"))
  ) {
    return true;
  }
  const markers = [
    posix.join(realDir, "Contents", "Info.plist"),
    posix.join(realDir, "Contents", "MacOS"),
    posix.join(realDir, "Info.plist"),
  ];
  return (await Promise.all(markers.map(exists))).some(Boolean);
}

export async function mayOpen(target: Target, platform: Platform): Promise<boolean> {
  // A macOS app or bundle is a folder too; opening one starts it, while plain folders such as
  // `reports.2026` should still open in Finder.
  if (target.isDirectory && platform === "darwin") {
    const real = await realpath(target.path);
    return !(await isMacBundle(target.path, real));
  }
  if (target.isDirectory) return true;
  if (!DOCUMENTS.has(extension(target.path, platform))) return false;
  if (!(await lstat(target.path)).isSymbolicLink()) return true;
  return DOCUMENTS.has(extension(await realpath(target.path), platform));
}

export interface Command {
  file: string;
  args: string[];
  /** Explorer exits with 1 even when it worked, so only a failure to start it counts. */
  ignoreExit: boolean;
}

export function command(
  action: Action,
  { path, isDirectory }: Target,
  platform: Platform,
  systemRoot = process.env.SystemRoot ?? "C:\\Windows",
): Command {
  if (platform === "darwin") {
    return {
      file: "/usr/bin/open",
      args: action === "reveal" ? ["-R", path] : [path],
      ignoreExit: false,
    };
  }
  // Explorer parses its own command line: it splits at commas and wants the quotes around the path
  // only, not around `/select,` as Node would put them. The path has no quote in it (see locate),
  // and only a drive's root ends with a backslash, which needs no quotes.
  const quoted = path.endsWith("\\") ? path : `"${path}"`;
  return {
    file: win32.join(systemRoot, "explorer.exe"),
    args: [action === "reveal" && !isDirectory ? `/select,${quoted}` : quoted],
    ignoreExit: true,
  };
}

/** Without what Electron and Paseo set for themselves: it would make VS Code start as plain Node. */
function appEnvironment(): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) => !/^(?:ELECTRON_|NODE_|PASEO_|ESBUILD_)/i.test(name),
    ),
  );
}

export function run({ file, args, ignoreExit }: Command): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, {
      shell: false,
      detached: ignoreExit,
      windowsVerbatimArguments: true,
      env: appEnvironment(),
      stdio: ["ignore", "ignore", ignoreExit ? "ignore" : "pipe"],
    });
    child.once("error", reject);
    if (ignoreExit) {
      child.once("spawn", () => {
        child.unref();
        resolve();
      });
      return;
    }
    let problem = "";
    child.stderr?.on("data", (chunk) => (problem += chunk));
    child.once("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(problem.trim() || `${file} exited with ${code}`));
    });
  });
}

export function launch(action: Action, target: Target, platform: Platform): Promise<void> {
  return run(command(action, target, platform));
}
