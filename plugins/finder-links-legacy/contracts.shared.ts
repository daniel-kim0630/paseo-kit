import { defineRpc } from "@getpaseo/plugin/server";
import { z } from "zod";

const inputSchema = z.object({
  /** The link as written, or a path. */
  href: z.string().min(1).max(16_384),
  /** `reveal` selects it in the file manager, `open` opens it in its default app. */
  action: z.enum(["reveal", "open"]),
  /** Where relative links start; without it, the daemon asks for the agent's or workspace's. */
  cwd: z.string().max(16_384).optional(),
  agentId: z.string().max(512).optional(),
  workspaceId: z.string().max(4096).optional(),
});

const resultSchema = z.object({
  status: z.enum([
    "done",
    /** Asked to open a type that could run code, so it was only selected. */
    "revealed-instead",
    "missing",
    "failed",
    /** The daemon runs on neither Windows nor macOS. */
    "unsupported",
  ]),
  path: z.string().optional(),
  message: z.string().optional(),
});

export type OpenLinkInput = z.infer<typeof inputSchema>;
export type OpenLinkResult = z.infer<typeof resultSchema>;

export const openLinkRpc = defineRpc({
  name: "links.open",
  input: inputSchema,
  output: resultSchema,
});
