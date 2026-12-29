import { createReadStream, promises as fs } from "node:fs";
import type { Readable } from "node:stream";
import * as zlib from "node:zlib";

const NEWLINE = 0x0a;
const CHUNK_BYTES = 1024 * 1024;

export type LineParser = (line: Buffer) => void;

/** Codex compresses older logs. Needs Node 22.15 or later, which every supported Paseo ships. */
function openLog(file: string, start: number): Readable {
  if (!file.endsWith(".zst")) {
    return createReadStream(file, { start, highWaterMark: CHUNK_BYTES });
  }
  if (typeof zlib.createZstdDecompress !== "function") {
    throw new Error("This Node.js cannot read zstd files");
  }
  const source = createReadStream(file);
  const output = zlib.createZstdDecompress();
  source.on("error", (error) => output.destroy(error));
  output.on("close", () => source.destroy());
  return source.pipe(output);
}

/**
 * Follows one append-only JSONL log: each `update` feeds only the complete lines added since the
 * last one. A log that shrank was rewritten and is read again from the start.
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
  private updating: Promise<boolean> | null = null;
  private parse: LineParser;
  readonly file: string;
  private readonly create: () => { state: State; parse: LineParser };

  constructor(file: string, create: () => { state: State; parse: LineParser }) {
    this.file = file;
    this.create = create;
    const created = create();
    this.state = created.state;
    this.parse = created.parse;
  }

  /** Whether the last look found something that is not read yet. */
  get isBehind(): boolean {
    return this.seen !== null && this.seen.size !== this.size;
  }

  /** Checks the file's size without opening it. */
  async look(now = Date.now()): Promise<number> {
    const { size, mtimeMs } = await fs.stat(this.file);
    // Windows can report a stale mtime while another process holds the log open.
    const grew = this.seen !== null && this.seen.size !== size;
    this.changedAt = Math.max(this.changedAt, mtimeMs, grew ? now : 0);
    this.seen = { size, at: now };
    return size;
  }

  /** Whether anything new was read. Concurrent calls share one read. */
  update(now = Date.now()): Promise<boolean> {
    this.updating ??= this.read(now).finally(() => {
      this.updating = null;
    });
    return this.updating;
  }

  private async read(now: number): Promise<boolean> {
    // Size, not mtime, for the reason above.
    const size = await this.look(now);
    if (size === this.size) return false;
    try {
      await this.readFrom(size);
    } finally {
      this.version += 1;
    }
    return true;
  }

  private async readFrom(size: number): Promise<void> {
    if (size < this.size || this.file.endsWith(".zst")) {
      const created = this.create();
      this.state = created.state;
      this.parse = created.parse;
      this.offset = 0;
    }
    // Lines can run to megabytes, so an unfinished one is kept in pieces and joined once.
    let pieces: Buffer[] = [];
    let pending = 0;
    for await (const chunk of openLog(this.file, this.offset) as AsyncIterable<Buffer>) {
      let from = 0;
      for (let at = chunk.indexOf(NEWLINE); at !== -1; at = chunk.indexOf(NEWLINE, from)) {
        const tail = chunk.subarray(from, at);
        this.parse(pieces.length > 0 ? Buffer.concat([...pieces, tail]) : tail);
        this.offset += pending + tail.length + 1;
        pieces = [];
        pending = 0;
        from = at + 1;
      }
      if (from < chunk.length) {
        pieces.push(chunk.subarray(from));
        pending += chunk.length - from;
      }
    }
    this.size = size;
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
