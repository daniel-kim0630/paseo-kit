import type { SessionContext } from "../contracts.shared";
import type { ClaudeLogState } from "./claude-log";
import type { CodexLogState } from "./codex-log";
import type { Config } from "./config";
import { normalizeModel } from "./pricing";

// Codex logs its context window; Claude Code does not, so its rules are repeated here:
// https://code.claude.com/docs/en/model-config#extended-context, checked on 2026-12-28.

const STANDARD = 200_000;
const LONG = 1_000_000;

/** The first version of each family that has a 1M window without the [1m] suffix. */
const LONG_SINCE: Readonly<Record<string, [major: number, minor: number]>> = {
  fable: [0, 0],
  mythos: [0, 0],
  opus: [4, 7],
  sonnet: [5, 0],
  haiku: [5, 5],
};

const is1m = (model: string | null) => /\[1m\]/i.test(model ?? "");
const isOn = (value: string | undefined) => /^(?:1|true|yes|on)$/i.test(value?.trim() ?? "");

/** The window a Claude model has by itself; null for names Claude Code would not know either. */
function defaultWindow(name: string): number | null {
  if (Object.hasOwn(LONG_SINCE, name)) return LONG; // A bare family name is its newest model.
  if (/^claude-\d/.test(name)) return STANDARD; // claude-3-5-sonnet
  const [, family = "", major, minor = "0"] =
    /^claude-([a-z]+)-(\d{1,2})(?:-(\d{1,2}))?(?!\d)/.exec(name) ?? [];
  const since = Object.hasOwn(LONG_SINCE, family) ? LONG_SINCE[family] : undefined;
  if (!since) return null;
  const [sinceMajor, sinceMinor] = since;
  const newer =
    Number(major) > sinceMajor || (Number(major) === sinceMajor && Number(minor) >= sinceMinor);
  return newer ? LONG : STANDARD;
}

/** `contextWindows` from usage-clock.json: by model name, else for all models of the agent. */
function configuredWindow(
  agent: "claude" | "codex",
  models: (string | null)[],
  { contextWindows }: Config,
): number | null {
  const entries = Object.entries(contextWindows);
  const byModel = (test: (key: string, model: string) => boolean) =>
    entries.find(([key]) => models.some((model) => model !== null && test(key, model)))?.[1];
  return (
    byModel((key, model) => key === model) ??
    byModel((key, model) => normalizeModel(key) === normalizeModel(model)) ??
    (Object.hasOwn(contextWindows, agent) ? contextWindows[agent] : undefined) ??
    null
  );
}

export function claudeContext(
  { context }: ClaudeLogState,
  selected: string | null,
  config: Config,
  env: NodeJS.ProcessEnv = process.env,
): SessionContext | null {
  if (!context) return null;
  const { tokens, model, requestedModel } = context;
  const last = normalizeModel(model);
  const wanted = normalizeModel(selected ?? "");
  // Paseo may know the selected model by family only, or by a name that says nothing ("default").
  const switched = Object.hasOwn(LONG_SINCE, wanted)
    ? !last.split("-").includes(wanted)
    : defaultWindow(wanted) !== null && wanted !== last;
  const name = switched ? wanted : last;
  const names = switched ? [selected] : [selected, requestedModel, model];
  // A selected name that cannot be compared must not take a configured window from the real one.
  const configured = configuredWindow("claude", [...names, name], config);
  if (configured !== null) return { tokens, window: configured, model: name };

  const disable1m = isOn(env.CLAUDE_CODE_DISABLE_1M_CONTEXT);
  let window = names.some(is1m) ? LONG : defaultWindow(name);
  if (window === LONG && disable1m) window = STANDARD;
  if (window === null) {
    const configuredMax = Number(env.CLAUDE_CODE_MAX_CONTEXT_TOKENS);
    window =
      Number.isFinite(configuredMax) && configuredMax >= 1000 ? Math.floor(configuredMax) : null;
  }
  // The conversation did not fit the window worked out above, so [1m] was on without a trace.
  // Never override an explicit CLAUDE_CODE_DISABLE_1M_CONTEXT setting.
  if (!disable1m && window === STANDARD && !switched && (tokens ?? 0) > STANDARD) window = LONG;
  return { tokens, window, model: name };
}

/** The newest reading among the logs of one thread. */
export function codexContext(
  states: CodexLogState[],
  selected: string | null,
  config: Config,
): SessionContext | null {
  const latest = states
    .flatMap(({ context }) => (context ? [context] : []))
    .reduce<CodexLogState["context"]>((a, b) => (a && a.at > b.at ? a : b), null);
  if (!latest) return null;
  const { tokens, window, model } = latest;
  return {
    tokens,
    window: configuredWindow("codex", [selected, model], config) ?? window,
    model: normalizeModel(model),
  };
}
