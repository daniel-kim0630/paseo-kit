// An agent for real-host.mjs, over ACP: it writes down every prompt in PROMPTS_FILE and answers "ok".
// A prompt that starts with "wait" keeps it running until it is cancelled or gets another one.
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
const update = (change) =>
  send({ method: "session/update", params: { sessionId: "keys", update: change } });
const availableCommands = [{ name: "tidy", description: "A command of the agent" }];
let running;
const finish = (stopReason) => {
  if (running !== undefined) send({ id: running, result: { stopReason } });
  running = undefined;
};

createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === "session/cancel") finish("cancelled");
  if (id === undefined || !method) return;
  if (method === "initialize") {
    send({ id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } });
  } else if (method === "session/new") {
    send({ id, result: { sessionId: "keys" } });
  } else if (method === "session/prompt") {
    const text = params.prompt.map((part) => part.text ?? "").join("");
    appendFileSync(process.env.PROMPTS_FILE, `${JSON.stringify(text)}\n`);
    finish("cancelled");
    update({ sessionUpdate: "available_commands_update", availableCommands });
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } });
    running = id;
    if (!text.startsWith("wait")) finish("end_turn");
  } else {
    send({ id, error: { code: -32601, message: `No ${method}` } });
  }
});
