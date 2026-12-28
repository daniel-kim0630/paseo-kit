import type { Balance, LimitWindow } from "../contracts.shared";

// Reads the plan limits out of what `claude -p /usage` prints, one line per window:
//
//   Current session: 9% used · resets Dec 28 at 7:20pm (Europe/Paris)
//   Current week (all models): 22% used · resets Jan 2, 2027 at 1pm (Europe/Paris)
//   Current week (Opus only): 5% used
//
// Plans with usage credits or a spend limit add an amount. Its wording varies between versions and
// plans, so the parts are looked for one by one:
//
//   Spend limit: 54% used · $271.40 / $500.00 spent this month · resets Jan 1 at 12am (UTC)
//   Usage credits: $12.50 of $50.00 spent (25% used)
//   Spend (UTC): $13.06 today · $80.76 this week · $272.06 this month

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const DAY_MS = 24 * 60 * 60_000;
const WINDOW = /^\s*(.+?):\s*(\d+(?:\.\d+)?)%\s*used(?:\W+resets?\s+(.+?))?\s*$/i;
const RESET =
  /^(?:([a-z]{3})[a-z]*\.?\s*(\d{1,2})(?:,\s*(\d{4}))?(?:,|\s+at)?\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?(?:\s*\(([^)]+)\))?$/i;

interface WallClock {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
}

const asUtc = (wall: WallClock) =>
  Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute);

function wallClockAt(timestamp: number, timeZone: string | undefined): WallClock {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
  }).formatToParts(timestamp);
  const get = (type: string) => Number(parts.find((part) => part.type === type)?.value);
  return {
    year: get("year"),
    month: get("month"),
    day: get("day"),
    hour: get("hour"),
    minute: get("minute"),
  };
}

function toEpoch(wall: WallClock, timeZone: string | undefined): number {
  const target = asUtc(wall);
  let guess = target;
  // Two rounds settle the offset, also across a daylight saving change.
  for (let round = 0; round < 2; round += 1) {
    guess += target - asUtc(wallClockAt(guess, timeZone));
  }
  return guess;
}

function knownZone(zone: string | undefined): string | undefined {
  try {
    if (zone) new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return zone;
  } catch {
    return undefined;
  }
}

export function parseResetTime(text: string, now: number): number | null {
  const match = RESET.exec(text.trim());
  if (!match) return null;
  const [, monthName, day, year, hourText, minuteText, meridiem, zone] = match;
  if (!meridiem && !minuteText) return null;
  let hour = Number(hourText);
  const minute = Number(minuteText ?? 0);
  if (meridiem) hour = (hour % 12) + (meridiem.toLowerCase() === "pm" ? 12 : 0);
  if (hour > 23 || minute > 59) return null;
  const timeZone = knownZone(zone?.trim());
  const today = wallClockAt(now, timeZone);
  if (monthName && day) {
    const month = MONTHS.indexOf(monthName.toLowerCase()) + 1;
    if (month === 0) return null;
    const at = (atYear: number) =>
      toEpoch({ year: atYear, month, day: Number(day), hour, minute }, timeZone);
    if (year) return at(Number(year));
    // Without a year: the next such date, allowing for a reset that has just passed.
    return at(today.year) > now - DAY_MS ? at(today.year) : at(today.year + 1);
  }
  const at = toEpoch({ ...today, hour, minute }, timeZone);
  return at > now - 60_000 ? at : at + DAY_MS;
}

const LINE = /^\s*([^:]{1,60}):\s*(\S.*?)\s*$/;
/** Not "Total cost", which is the session's. */
const MONEY_LABEL =
  /\b(?:spend|spending|extra usage|usage credits?|credits?|credit balance|budget|balance|overages?|month|monthly)\b/i;
const AMOUNT = String.raw`([-−]?[$€£][-−]?)\s?(\d[\d,]*(?:\.\d+)?)([KM]\b)?`;
const PAIR = new RegExp(
  String.raw`${AMOUNT}(?:\s+(?:spent|used))?\s*(?:\/|out of|of)\s*${AMOUNT}`,
  "i",
);
const LEFT = new RegExp(String.raw`${AMOUNT}\s+(?:left|remaining|available)\b`, "i");
const THIS_MONTH = new RegExp(String.raw`${AMOUNT}(?:\s+(?:spent|used))?\s+this month\b`, "i");
const SPENT = new RegExp(String.raw`${AMOUNT}\s+(?:spent|used)\b`, "i");
const ONLY_AMOUNT = new RegExp(String.raw`^${AMOUNT}$`, "i");

type Unit = Balance["unit"];

function amountOf(match: RegExpExecArray | null, group = 1): { unit: Unit; value: number } | null {
  const [rawUnit, digits, scale] = match?.slice(group, group + 3) ?? [];
  if (!rawUnit || !digits) return null;
  // Reject negative amounts (e.g. `-$8` or `$-8`) rather than turning them positive.
  if (/[-−]/.test(rawUnit)) return null;
  const factor = { K: 1000, M: 1_000_000 }[scale?.toUpperCase() ?? ""] ?? 1;
  const value = Number(digits.replaceAll(",", "")) * factor;
  if (!Number.isFinite(value) || value < 0) return null;
  return { unit: rawUnit as Unit, value };
}

type Period = "Monthly" | "Weekly" | "Daily" | null;

function periodOf(
  label: string,
  rest: string,
  resets: string | null,
  resetsAt: number | null,
  now: number,
): Period {
  const text = `${label} ${rest}`;
  if (/\bmonth/i.test(text)) return "Monthly";
  if (/\bweek/i.test(text)) return "Weekly";
  if (/\b(?:today|day|daily)\b/i.test(text)) return "Daily";
  // Claude counts usage credits per calendar month.
  if (/usage credit|extra usage|overage/i.test(label)) return "Monthly";
  // Otherwise the reset tells: on the first of a month, or further away than a week.
  if (/^[a-z]{3,9}\.?\s+1(?!\d)/i.test(resets ?? "")) return "Monthly";
  return resetsAt !== null && resetsAt - now > 8 * DAY_MS ? "Monthly" : null;
}

function parseMoneyLine(
  label: string,
  rest: string,
  now: number,
): { windows: LimitWindow[]; balances: Balance[] } | null {
  const pair = PAIR.exec(rest);
  const pairUsed = pair ? amountOf(pair, 1) : null;
  const pairLimit = pair ? amountOf(pair, 4) : null;
  if (pair && (!pairUsed || !pairLimit)) return null;
  const limit = pairLimit;
  const left = amountOf(LEFT.exec(rest));
  const only = amountOf(ONLY_AMOUNT.exec(rest));
  const isBalance = /balance/i.test(label);
  const monthSpend = amountOf(THIS_MONTH.exec(rest));
  const used =
    pairUsed ?? monthSpend ?? amountOf(SPENT.exec(rest)) ?? (isBalance ? null : only);
  const remaining = left ?? (isBalance ? only : null);
  const unlimited = !limit && !remaining && /\b(?:unlimited|no (?:monthly )?limit)\b/i.test(rest);
  const percentText = /(\d+(?:\.\d+)?)%\s*used/i.exec(rest)?.[1];

  const resets =
    /\bresets?\s+(.+?)(?:\s+[·•|]\s.*)?$/i.exec(rest)?.[1]?.replace(/^([^(]*)\)$/, "$1") ?? null;
  const resetsAt = resets ? parseResetTime(resets, now) : null;
  const period = periodOf(label, rest, resets, resetsAt, now);
  const named =
    !period || /month|week|day|daily/i.test(label)
      ? label
      : `${period} ${label[0]?.toLowerCase()}${label.slice(1)}`;

  let usedPercent = percentText === undefined ? null : Number(percentText);
  if (usedPercent === null && used && limit) {
    usedPercent = limit.value > 0 ? (used.value / limit.value) * 100 : 100;
  }
  const windows: LimitWindow[] =
    usedPercent === null
      ? []
      : [
          {
            label: named,
            usedPercent,
            resetsAt,
            resetsText: resetsAt === null ? resets : null,
          },
        ];

  const unit = (limit ?? remaining ?? used)?.unit;
  // Spend without a limit is only worth something when it is known to be the month's.
  const usable = limit || remaining || unlimited || (used && period === "Monthly");
  const balances: Balance[] = usable
    ? [
        {
          label: named,
          unit: unit ?? "$",
          used: used?.value ?? null,
          limit: limit?.value ?? null,
          remaining:
            remaining?.value ?? (limit && used ? Math.max(0, limit.value - used.value) : null),
          unlimited,
          source: "plan",
        },
      ]
    : [];
  return windows.length + balances.length > 0 ? { windows, balances } : null;
}

export function parseUsage(
  text: string,
  now = Date.now(),
): { windows: LimitWindow[]; balances: Balance[] } {
  const windows: LimitWindow[] = [];
  const balances: Balance[] = [];
  for (const line of text.split(/\r?\n/)) {
    const [, label = "", rest = ""] = LINE.exec(line) ?? [];
    const money = MONEY_LABEL.test(label) ? parseMoneyLine(label.trim(), rest, now) : null;
    if (money) {
      windows.push(...money.windows);
      balances.push(...money.balances);
      continue;
    }
    const match = WINDOW.exec(line);
    if (!match) continue;
    const [, name = "", percent, resets] = match;
    const resetsAt = resets ? parseResetTime(resets, now) : null;
    windows.push({
      label: name,
      usedPercent: Number(percent),
      resetsAt,
      resetsText: resetsAt === null ? (resets ?? null) : null,
    });
  }
  return { windows, balances };
}

export const parseUsageText = (text: string, now = Date.now()): LimitWindow[] =>
  parseUsage(text, now).windows;
