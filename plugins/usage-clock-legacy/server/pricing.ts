import { readConfig, type Config } from "./config";

// API list prices in dollars per million tokens, checked on 2026-12-28 against LiteLLM's table.

interface Rates {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cacheWrite1h: number;
}

interface Price extends Rates {
  /** Prices for a whole request once its prompt is longer than `above` tokens. */
  long?: Rates & { above: number };
  /** Multiplier for Claude's fast mode and Codex's fast (priority) tier. */
  fast?: number;
}

function claude(input: number, output: number, cacheRead: number, fast?: number): Price {
  return { input, output, cacheRead, cacheWrite: input * 1.25, cacheWrite1h: input * 2, fast };
}

function gpt(input: number, output: number, cacheRead: number, fast?: number): Price {
  return { input, output, cacheRead, cacheWrite: input * 1.25, cacheWrite1h: input * 1.25, fast };
}

/** GPT-5.4 and later: a prompt over 272K tokens doubles input and adds half to output. */
function gptLong(input: number, output: number, cacheRead: number, fast = 2): Price {
  const long = { above: 272_000, ...gpt(input * 2, output * 1.5, cacheRead * 2) };
  return { ...gpt(input, output, cacheRead, fast), long };
}

const PRICES: Readonly<Record<string, Price>> = {
  "claude-fable-5-2": claude(8, 40, 0.2, 2),
  "claude-fable-5-1": claude(10, 50, 0.25),
  "claude-fable-5": claude(10, 50, 1),
  "claude-mythos-5-2": claude(8, 40, 0.2, 2),
  "claude-mythos-5-1": claude(10, 50, 0.25),
  "claude-mythos-5": claude(10, 50, 1),
  "claude-opus-5-6": claude(4, 20, 0.2),
  "claude-opus-5-5": claude(4, 20, 0.2, 2),
  "claude-opus-5": claude(5, 25, 0.5, 2),
  "claude-opus-4-8": claude(5, 25, 0.5),
  "claude-opus-4-7": claude(5, 25, 0.5),
  "claude-opus-4-6": claude(5, 25, 0.5),
  "claude-opus-4-5": claude(5, 25, 0.5),
  "claude-opus-4-1": claude(15, 75, 1.5),
  "claude-opus-4": claude(15, 75, 1.5),
  "claude-sonnet-5-6": claude(2, 10, 0.1),
  "claude-sonnet-5-5": claude(2, 10, 0.1),
  "claude-sonnet-5": claude(2, 10, 0.2),
  "claude-sonnet-4-6": claude(3, 15, 0.3),
  "claude-sonnet-4-5": claude(3, 15, 0.3),
  "claude-sonnet-4": claude(3, 15, 0.3),
  "claude-haiku-5-5": {
    ...claude(0.1, 0.5, 0.01),
    long: { above: 100_000, ...claude(0.5, 2.5, 0.05) },
  },
  "claude-haiku-4-5": claude(1, 5, 0.1),
  "gpt-6.3-astra": gptLong(8, 40, 0.4),
  "gpt-6.2-astra": gptLong(8, 40, 0.4),
  "gpt-6.2-sol": gptLong(2, 10, 0.1),
  "gpt-6.1-sol": gptLong(2, 10, 0.1),
  "gpt-6.1-terra": gptLong(1, 5, 0.05),
  "gpt-6-astra": gptLong(10, 50, 1),
  "gpt-6-sol": gptLong(2, 10, 0.2),
  "gpt-6-luna": gptLong(0.1, 0.5, 0.01),
  "gpt-5.6": gptLong(5, 30, 0.5),
  "gpt-5.6-sol": gptLong(5, 30, 0.5),
  "gpt-5.6-terra": gptLong(2, 12, 0.2),
  "gpt-5.6-luna": gptLong(0.2, 1.2, 0.02),
  // Codex's automatic approval reviewer; ccusage prices it as gpt-5.6-luna too.
  "codex-auto-review": gptLong(0.2, 1.2, 0.02),
  "gpt-5.5": gptLong(5, 30, 0.5, 2.5),
  "gpt-5.4": gptLong(2.5, 15, 0.25),
  "gpt-5.4-mini": gpt(0.75, 4.5, 0.075, 2),
  "gpt-5.4-nano": gpt(0.2, 1.25, 0.02),
  "gpt-5.3-codex": gpt(1.75, 14, 0.175, 2),
  "gpt-5.2": gpt(1.75, 14, 0.175, 2),
  "gpt-5.2-codex": gpt(1.75, 14, 0.175),
  "gpt-5.1": gpt(1.25, 10, 0.125, 2),
  "gpt-5.1-codex": gpt(1.25, 10, 0.125),
  "gpt-5.1-codex-max": gpt(1.25, 10, 0.125),
  "gpt-5.1-codex-mini": gpt(0.25, 2, 0.025),
  "gpt-5": gpt(1.25, 10, 0.125, 2),
  "gpt-5-codex": gpt(1.25, 10, 0.125),
  "gpt-5-mini": gpt(0.25, 2, 0.025),
};

const WEB_SEARCH_COST = 0.01;
// Claude 4.6 and later cost 10% more when inference is pinned to the US.
const US_ONLY_FACTOR = 1.1;

// What may follow a model name without making it another model: a release date, "latest", a
// reasoning effort, a Bedrock version or a context window size such as [1m].
const VARIANT =
  /(?:[-@](?:\d{8}|\d{4}-\d{2}-\d{2}|latest|minimal|low|medium|high|xhigh|max|thinking|v\d+(?::\d+)?)|\[\d+[km]\])$/;

/** "us.anthropic.claude-opus-5-6-v1:0" and "claude-opus-5-6[1m]" are both "claude-opus-5-6". */
export function normalizeModel(model: string): string {
  let name = model
    .trim()
    .toLowerCase()
    .replace(/^.*\//, "")
    .replace(/^(?:[a-z-]+\.)?anthropic\./, "");
  while (!Object.hasOwn(PRICES, name) && VARIANT.test(name)) name = name.replace(VARIANT, "");
  return name;
}

function priceOf(model: string, config: Config): Price | null {
  const name = normalizeModel(model);
  const own = [model, name].find((key) => Object.hasOwn(config.prices, key));
  const custom = own === undefined ? undefined : config.prices[own];
  if (custom) {
    return {
      ...custom,
      cacheWrite: custom.cacheWrite ?? custom.input * 1.25,
      cacheWrite1h: custom.cacheWrite1h ?? custom.input * 2,
    };
  }
  return Object.hasOwn(PRICES, name) ? (PRICES[name] ?? null) : null;
}

/** One model request. */
export interface Request {
  model: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** The part of `cacheWrite` written to Claude's 1-hour cache. */
  cacheWrite1h: number;
  webSearches?: number;
  fast?: boolean;
  usOnly?: boolean;
}

/** What a request costs in dollars, or null for a model without a known price. */
export function costOf(request: Request, config = readConfig()): number | null {
  const price = priceOf(request.model, config);
  if (!price) return null;
  const prompt = request.input + request.cacheRead + request.cacheWrite;
  const rates = price.long && prompt > price.long.above ? price.long : price;
  const write1h = Math.min(request.cacheWrite1h, request.cacheWrite);
  const tokens =
    (request.input * rates.input +
      request.output * rates.output +
      request.cacheRead * rates.cacheRead +
      (request.cacheWrite - write1h) * rates.cacheWrite +
      write1h * rates.cacheWrite1h) /
    1_000_000;
  const factor = (request.fast ? (price.fast ?? 1) : 1) * (request.usOnly ? US_ONLY_FACTOR : 1);
  return tokens * factor + (request.webSearches ?? 0) * WEB_SEARCH_COST;
}
