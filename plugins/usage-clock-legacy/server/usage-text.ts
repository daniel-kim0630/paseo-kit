import type { LimitWindow } from "../contracts.shared";

// Reads the plan limits out of what `claude -p /usage` prints, one line per window:
//
//   Current session: 9% used · resets Dec 28 at 7:20pm (Europe/Paris)
//   Current week (all models): 22% used · resets Jan 2, 2027 at 1pm (Europe/Paris)
//   Current week (Opus only): 5% used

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

export function parseUsageText(text: string, now = Date.now()): LimitWindow[] {
  return text.split(/\r?\n/).flatMap((line) => {
    const match = WINDOW.exec(line);
    if (!match) return [];
    const [, label = "", percent, resets] = match;
    const resetsAt = resets ? parseResetTime(resets, now) : null;
    return [
      {
        label,
        usedPercent: Number(percent),
        resetsAt,
        resetsText: resetsAt === null ? (resets ?? null) : null,
      },
    ];
  });
}
