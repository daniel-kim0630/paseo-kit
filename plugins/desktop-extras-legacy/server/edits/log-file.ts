import { createHash, type Hash } from "node:crypto";
import { constants as fsConstants, promises as fs, type BigIntStats } from "node:fs";
import path from "node:path";
import type { Readable } from "node:stream";
import * as zlib from "node:zlib";

const NEWLINE = 0x0a;
const CHUNK_BYTES = 1024 * 1024;
/** Cap per-line buffering so a corrupt newline-less or huge decompressed line cannot exhaust RAM. */
export const MAX_LINE_BYTES = 16 * 1024 * 1024;
const OPEN_FLAGS = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);

export type LineParser = (line: Buffer) => void;

export interface LogFileOptions {
  maxLineBytes?: number;
  allowedRoots?: readonly string[];
}

interface FileMeta {
  size: number;
  dev: bigint;
  ino: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
}

const notRegularFile = (file: string): NodeJS.ErrnoException =>
  Object.assign(new Error(`Log path is not a regular file inside allowed roots: ${file}`), {
    code: "ENOENT",
  });

export function isInsideRoot(target: string, root: string): boolean {
  const compareTarget = process.platform === "win32" ? target.toLowerCase() : target;
  const compareRoot = process.platform === "win32" ? root.toLowerCase() : root;
  const rel = path.relative(compareRoot, compareTarget);
  return (
    rel !== "" &&
    rel !== ".." &&
    !rel.startsWith(`..${path.sep}`) &&
    !rel.startsWith("../") &&
    !path.isAbsolute(rel)
  );
}

/**
 * Verifies via `lstat` (every component below a root) and `realpath` containment that `file` is a
 * regular file with no symlink or Windows directory junction anywhere along its path below `roots`.
 */
export async function inspectSafeLogFile(
  file: string,
  roots?: readonly string[],
): Promise<BigIntStats> {
  const resolvedFile = path.resolve(file);
  if (!roots) {
    const stats = await fs.lstat(resolvedFile, { bigint: true });
    if (!stats.isFile() || stats.isSymbolicLink()) throw notRegularFile(file);
    return stats;
  }
  for (const rawRoot of roots) {
    const root = path.resolve(rawRoot);
    if (!isInsideRoot(resolvedFile, root)) continue;
    const rel = path.relative(root, resolvedFile);
    const segments = rel.split(/[\\/]+/).filter(Boolean);
    let current = root;
    let finalStats: BigIntStats | null = null;
    for (let i = 0; i < segments.length; i += 1) {
      current = path.join(current, segments[i]!);
      const stats = await fs.lstat(current, { bigint: true });
      if (stats.isSymbolicLink()) throw notRegularFile(file);
      const isLast = i === segments.length - 1;
      if (isLast) {
        if (!stats.isFile()) throw notRegularFile(file);
        finalStats = stats;
      } else if (!stats.isDirectory()) {
        throw notRegularFile(file);
      }
    }
    if (!finalStats) throw notRegularFile(file);
    const [realRoot, realFile] = await Promise.all([
      fs.realpath(root),
      fs.realpath(resolvedFile),
    ]);
    if (!isInsideRoot(realFile, realRoot)) throw notRegularFile(file);
    return finalStats;
  }
  throw notRegularFile(file);
}

const metaOf = (stats: BigIntStats): FileMeta => ({
  size: Number(stats.size),
  dev: stats.dev,
  ino: stats.ino,
  mtimeNs: stats.mtimeNs,
  ctimeNs: stats.ctimeNs,
});

const sameMeta = (a: FileMeta, b: FileMeta): boolean =>
  a.size === b.size &&
  a.dev === b.dev &&
  a.ino === b.ino &&
  a.mtimeNs === b.mtimeNs &&
  a.ctimeNs === b.ctimeNs;

/** Verifies the entire consumed prefix `[0 .. length)` against its running SHA-256 digest. */
async function prefixMatches(
  handle: fs.FileHandle,
  length: number,
  expected: Buffer | null,
): Promise<boolean> {
  if (length <= 0 || !expected) return true;
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, length));
  let pos = 0;
  while (pos < length) {
    const want = Math.min(buffer.length, length - pos);
    const { bytesRead } = await handle.read(buffer, 0, want, pos);
    if (bytesRead === 0) return false;
    hash.update(buffer.subarray(0, bytesRead));
    pos += bytesRead;
  }
  return hash.digest().equals(expected);
}

/** Codex compresses older logs. Needs Node 22.15 or later, which every supported Paseo ships. */
function openStream(
  file: string,
  handle: fs.FileHandle,
  start: number,
): { stream: Readable; source: Readable } {
  const isZst = file.endsWith(".zst");
  const source = handle.createReadStream({
    start: isZst ? 0 : start,
    highWaterMark: CHUNK_BYTES,
    autoClose: false,
  });
  if (!isZst) return { stream: source, source };
  if (typeof zlib.createZstdDecompress !== "function") {
    source.destroy();
    throw new Error("This Node.js cannot read zstd files");
  }
  const output = zlib.createZstdDecompress();
  source.on("error", (error) => output.destroy(error));
  output.on("close", () => source.destroy());
  return { stream: source.pipe(output), source };
}

async function destroyStream(stream: Readable | null): Promise<void> {
  if (!stream || stream.destroyed || stream.closed) return;
  await new Promise<void>((resolve) => {
    stream.once("close", () => resolve());
    stream.destroy();
  });
}

/**
 * Follows one append-only JSONL log: each `update` feeds only the complete lines added since the
 * last one. A log that was replaced or rewritten (shorter, same size, or larger) is read again
 * from the start.
 */
export class LogFile<State> {
  state: State;
  /** Goes up whenever `state` may have changed. */
  version = 0;
  /** The last look at the file, whether or not it was read then. */
  seen: { size: number; at: number } | null = null;
  /** When the log was last written, as far as known. */
  changedAt = 0;
  private offset = 0;
  private size = -1;
  private seenMeta: FileMeta | null = null;
  private readMeta: FileMeta | null = null;
  private prefixHash: Hash = createHash("sha256");
  private prefixDigest: Buffer | null = null;
  private skipping = false;
  private updating: Promise<boolean> | null = null;
  private parse: LineParser;
  readonly file: string;
  private readonly create: () => { state: State; parse: LineParser };
  private readonly maxLineBytes: number;
  private readonly allowedRoots: readonly string[] | undefined;

  constructor(
    file: string,
    create: () => { state: State; parse: LineParser },
    options?: number | LogFileOptions,
  ) {
    this.file = file;
    this.create = create;
    if (typeof options === "number") {
      this.maxLineBytes = options;
      this.allowedRoots = undefined;
    } else {
      this.maxLineBytes = options?.maxLineBytes ?? MAX_LINE_BYTES;
      this.allowedRoots = options?.allowedRoots;
    }
    const created = create();
    this.state = created.state;
    this.parse = created.parse;
  }

  /** Whether the last look found something that is not read yet. */
  get isBehind(): boolean {
    if (this.seenMeta === null) return false;
    return this.readMeta === null || !sameMeta(this.seenMeta, this.readMeta);
  }

  /** Checks the file's size and safety without opening it. */
  async look(now = Date.now()): Promise<number> {
    const stats = await inspectSafeLogFile(this.file, this.allowedRoots);
    const meta = metaOf(stats);
    const mtimeMs = Number(stats.mtimeNs / 1_000_000n);
    // Windows can report a stale mtime while another process holds the log open.
    const changed = this.seenMeta !== null && !sameMeta(this.seenMeta, meta);
    this.changedAt = Math.max(this.changedAt, mtimeMs, changed ? now : 0);
    this.seen = { size: meta.size, at: now };
    this.seenMeta = meta;
    return meta.size;
  }

  /** Whether anything new was read. Concurrent calls share one read. */
  update(now = Date.now()): Promise<boolean> {
    this.updating ??= this.read(now).finally(() => {
      this.updating = null;
    });
    return this.updating;
  }

  private reset(): void {
    const created = this.create();
    this.state = created.state;
    this.parse = created.parse;
    this.offset = 0;
    this.prefixHash = createHash("sha256");
    this.prefixDigest = null;
    this.skipping = false;
  }

  private async read(now: number): Promise<boolean> {
    await this.look(now);
    const meta = this.seenMeta!;
    if (this.readMeta !== null && sameMeta(this.readMeta, meta)) return false;
    try {
      await this.readFrom(meta);
    } finally {
      this.version += 1;
    }
    return true;
  }

  private async readFrom(meta: FileMeta): Promise<void> {
    let handle: fs.FileHandle;
    try {
      handle = await fs.open(this.file, OPEN_FLAGS);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ELOOP") throw notRegularFile(this.file);
      throw error;
    }
    let stream: Readable | null = null;
    let source: Readable | null = null;
    const isZst = this.file.endsWith(".zst");
    try {
      const opened = await handle.stat({ bigint: true });
      if (!opened.isFile() || opened.dev !== meta.dev || opened.ino !== meta.ino) {
        throw notRegularFile(this.file);
      }
      const replaced =
        this.readMeta !== null &&
        (meta.dev !== this.readMeta.dev || meta.ino !== this.readMeta.ino);
      const sameSizeRewritten =
        this.readMeta !== null && meta.size === this.size && !sameMeta(meta, this.readMeta);
      let mustReset = isZst || replaced || sameSizeRewritten || meta.size < this.size;
      if (!mustReset && this.offset > 0 && !(await prefixMatches(handle, this.offset, this.prefixDigest))) {
        mustReset = true;
      }
      if (mustReset) this.reset();

      ({ stream, source } = openStream(this.file, handle, this.offset));
      // Lines can run to megabytes, so an unfinished one is kept in pieces and joined once, up to maxLineBytes.
      let pieces: Buffer[] = [];
      let pending = 0;
      for await (const chunk of stream as AsyncIterable<Buffer>) {
        let from = 0;
        for (let at = chunk.indexOf(NEWLINE); at !== -1; at = chunk.indexOf(NEWLINE, from)) {
          const tail = chunk.subarray(from, at);
          const withNewline = chunk.subarray(from, at + 1);
          if (this.skipping) {
            if (!isZst) this.prefixHash.update(withNewline);
            this.offset += tail.length + 1;
            this.skipping = false;
          } else {
            if (!isZst) {
              for (const piece of pieces) this.prefixHash.update(piece);
              this.prefixHash.update(withNewline);
            }
            if (pending + tail.length <= this.maxLineBytes) {
              this.parse(pieces.length > 0 ? Buffer.concat([...pieces, tail]) : tail);
            }
            this.offset += pending + tail.length + 1;
          }
          pieces = [];
          pending = 0;
          from = at + 1;
        }
        if (from < chunk.length) {
          const rest = chunk.subarray(from);
          if (this.skipping) {
            if (!isZst) this.prefixHash.update(rest);
            this.offset += rest.length;
          } else if (pending + rest.length > this.maxLineBytes) {
            if (!isZst) {
              for (const piece of pieces) this.prefixHash.update(piece);
              this.prefixHash.update(rest);
            }
            this.offset += pending + rest.length;
            this.skipping = true;
            pieces = [];
            pending = 0;
          } else {
            pieces.push(rest);
            pending += rest.length;
          }
        }
      }
      this.size = meta.size;
      this.readMeta = meta;
    } finally {
      this.prefixDigest = !isZst && this.offset > 0 ? this.prefixHash.copy().digest() : null;
      if (stream !== source) stream?.destroy();
      await destroyStream(source);
      await handle.close();
    }
  }
}

export function parseJson(line: Buffer): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(line.toString("utf8"));
    return asObject(value);
  } catch {
    // A damaged line; the rest of the log is still good.
    return null;
  }
}

export const asObject = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;

export const asNumber = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) ? value : 0;

export const asString = (value: unknown): string | null =>
  typeof value === "string" && value.length > 0 ? value : null;
