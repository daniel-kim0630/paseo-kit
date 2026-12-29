import { defineRpc } from "@getpaseo/plugin/server";
import { z } from "zod";

/** Files listed per turn and for the session; the counts always include all of them. */
export const MAX_FILES = 200;
/** Maximum turns returned in one RPC response. */
export const MAX_TURNS = 1000;

const inputSchema = z.object({
  agentId: z.string().min(1).max(512),
  provider: z.string().max(512),
  /** The id Claude Code or Codex gave the session, which names its log. */
  sessionId: z.string().max(512).nullable(),
  cwd: z.string().max(16_384),
  /** How many turns with edits to return, newest first. */
  turns: z.number().int().min(1).max(MAX_TURNS),
  /** The `version` the app already shows. */
  known: z.string().max(512).optional(),
});

const countsSchema = z.object({
  added: z.number(),
  removed: z.number(),
  /** Some of it had to be estimated, for example because Paseo cut a long diff. */
  approximate: z.boolean(),
});

const fileSchema = countsSchema.extend({
  path: z.string(),
  /** Relative to the agent's folder when it is in there. */
  label: z.string(),
  kind: z.enum(["edited", "new", "deleted"]),
});

const changesSchema = countsSchema.extend({
  /** Sorted by path, at most `MAX_FILES`. */
  files: z.array(fileSchema),
  fileCount: z.number(),
});

const turnSchema = changesSchema.extend({
  id: z.string(),
  /** The start of the message that began the turn. */
  title: z.string(),
  at: z.number().nullable(),
});

const reportSchema = z.object({
  status: z.literal("ok"),
  version: z.string(),
  /** Where the numbers come from: the agent's own log, or the chat as Paseo keeps it. */
  source: z.enum(["claude", "codex", "chat"]),
  session: changesSchema,
  /** Newest first. The latest turn is there even when it edited nothing, others are not. */
  turns: z.array(turnSchema),
  olderTurns: z.number(),
});

const resultSchema = z.discriminatedUnion("status", [
  reportSchema,
  z.object({ status: z.literal("unchanged") }),
]);

export type EditsInput = z.infer<typeof inputSchema>;
export type FileChange = z.infer<typeof fileSchema>;
export type Changes = z.infer<typeof changesSchema>;
export type TurnChanges = z.infer<typeof turnSchema>;
export type EditsReport = z.infer<typeof reportSchema>;
export type EditsResult = z.infer<typeof resultSchema>;

export const readEditsRpc = defineRpc({
  name: "edits.read",
  input: inputSchema,
  output: resultSchema,
});
