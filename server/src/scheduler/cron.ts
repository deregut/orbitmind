/**
 * Dependency-free cron + time-zone engine, DST-aware.
 *
 * Standard 5-field cron (minute hour day-of-month month day-of-week):
 *  - day-of-week 0-7 (0 and 7 = Sunday), names SUN..SAT / JAN..DEC accepted
 *  - `*`, lists, ranges, steps (`*\/5`, `1-10/2`, `5/15` = 5,20,35,50)
 *  - when both day-of-month and day-of-week are restricted, a day matches
 *    if EITHER matches (Vixie cron semantics)
 *
 * Next-run search walks calendar days in the target zone (not minutes), so
 * it is cheap even for sparse schedules. Wall-clock times that fall in a
 * DST gap are shifted forward by the gap (02:30 → 03:30); ambiguous times
 * (DST fall-back) run once, at the earlier instant.
 */

export type ScheduleType = "once" | "interval" | "daily" | "weekly" | "cron";

export interface CronSpec {
  minute: number[];
  hour: number[];
  dom: number[];
  month: number[];
  dow: number[]; // 0 = Sunday
  domRestricted: boolean;
  dowRestricted: boolean;
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

function parseField(field: string, min: number, max: number, names?: string[]): number[] {
  const out = new Set<number>();
  const val = (s: string): number => {
    const lower = s.toLowerCase();
    if (names) {
      const i = names.indexOf(lower);
      if (i >= 0) return i + (names === MONTHS ? 1 : 0);
    }
    if (!/^\d+$/.test(s)) throw new Error(`Bad cron value: ${s}`);
    return parseInt(s, 10);
  };
  for (const part of field.split(",")) {
    const p = part.trim();
    if (!p) throw new Error(`Bad cron field: ${field}`);
    const [rangePart, stepPart] = p.split("/");
    const step = stepPart === undefined ? 1 : parseInt(stepPart, 10);
    if (!Number.isInteger(step) || step < 1) throw new Error(`Bad cron step: ${p}`);
    let start: number;
    let end: number;
    if (rangePart === "*") { start = min; end = max; }
    else if (rangePart!.includes("-")) {
      const [a, b] = rangePart!.split("-");
      start = val(a!); end = val(b!);
    } else {
      start = val(rangePart!);
      end = stepPart === undefined ? start : max;
    }
    if (start < min || end > max || start > end) throw new Error(`Cron value out of range: ${p}`);
    for (let i = start; i <= end; i += step) out.add(i);
  }
  return [...out].sort((a, b) => a - b);
}

export function parseCron(expr: string): CronSpec {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) throw new Error("Cron must have 5 fields");
  const dowRaw = parseField(fields[4]!, 0, 7, DAYS).map((d) => (d === 7 ? 0 : d));
  return {
    minute: parseField(fields[0]!, 0, 59),
    hour: parseField(fields[1]!, 0, 23),
    dom: parseField(fields[2]!, 1, 31),
    month: parseField(fields[3]!, 1, 12, MONTHS),
    dow: [...new Set(dowRaw)].sort((a, b) => a - b),
    domRestricted: fields[2] !== "*",
    dowRestricted: fields[4] !== "*",
  };
}

// ---------- time-zone helpers ----------
const fmtCache = new Map<string, Intl.DateTimeFormat>();
function formatter(tz: string): Intl.DateTimeFormat {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hourCycle: "h23",
      year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit",
    });
    fmtCache.set(tz, f);
  }
  return f;
}

export function assertTimeZone(tz: string): void {
  try { formatter(tz); } catch { throw new Error(`Unknown time zone: ${tz}`); }
}

interface Wall { y: number; mo: number; d: number; h: number; mi: number; s: number }

export function wallClock(instant: number, tz: string): Wall {
  const parts: Record<string, string> = {};
  for (const p of formatter(tz).formatToParts(new Date(instant))) parts[p.type] = p.value;
  return {
    y: +parts.year!, mo: +parts.month!, d: +parts.day!,
    h: +parts.hour! % 24, mi: +parts.minute!, s: +parts.second!,
  };
}

function offsetMs(instant: number, tz: string): number {
  const w = wallClock(instant, tz);
  return Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi, w.s) - Math.floor(instant / 1000) * 1000;
}

/** The UTC instant for a wall-clock time in `tz`. Gap → first instant after
 *  the gap; overlap → the earlier instant. */
export function zonedToUtc(y: number, mo: number, d: number, h: number, mi: number, tz: string): number {
  const naive = Date.UTC(y, mo - 1, d, h, mi);
  const candidates = new Set<number>();
  for (const probe of [naive - 36e5 * 14, naive, naive + 36e5 * 14]) {
    candidates.add(naive - offsetMs(probe, tz));
  }
  const exact = [...candidates]
    .filter((t) => { const w = wallClock(t, tz); return w.y === y && w.mo === mo && w.d === d && w.h === h && w.mi === mi; })
    .sort((a, b) => a - b);
  if (exact.length) return exact[0]!;
  // DST gap: the pre-transition offset gives the latest candidate, which
  // lands after the gap (e.g. 02:30 on spring-forward day runs at 03:30).
  return Math.max(...candidates);
}

function daysInMonth(y: number, mo: number): number {
  return new Date(Date.UTC(y, mo, 0)).getUTCDate();
}

/** Next instant strictly after `from` matching `spec` in `tz`. */
export function nextCronRun(spec: CronSpec, from: Date, tz: string): Date {
  assertTimeZone(tz);
  const start = wallClock(from.getTime(), tz);
  let y = start.y, mo = start.mo, d = start.d;
  for (let i = 0; i < 366 * 5; i++) {
    if (spec.month.includes(mo)) {
      const dow = new Date(Date.UTC(y, mo - 1, d)).getUTCDay();
      const domOk = spec.dom.includes(d);
      const dowOk = spec.dow.includes(dow);
      const dayOk = spec.domRestricted && spec.dowRestricted ? domOk || dowOk : domOk && dowOk;
      if (dayOk) {
        for (const h of spec.hour) {
          for (const mi of spec.minute) {
            const t = zonedToUtc(y, mo, d, h, mi, tz);
            if (t > from.getTime()) return new Date(t);
          }
        }
      }
    }
    d++;
    if (d > daysInMonth(y, mo)) { d = 1; mo++; if (mo > 12) { mo = 1; y++; } }
  }
  throw new Error("No future cron time found within 5 years");
}

export function matchesCron(spec: CronSpec, d: Date, tz = "UTC"): boolean {
  const w = wallClock(d.getTime(), tz);
  const dow = new Date(Date.UTC(w.y, w.mo - 1, w.d)).getUTCDay();
  const domOk = spec.dom.includes(w.d);
  const dowOk = spec.dow.includes(dow);
  const dayOk = spec.domRestricted && spec.dowRestricted ? domOk || dowOk : domOk && dowOk;
  return spec.minute.includes(w.mi) && spec.hour.includes(w.h) && spec.month.includes(w.mo) && dayOk;
}

// ---------- schedule specs ----------
function parseHHMM(s: string): { h: number; m: number } {
  const m = s.trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) throw new Error(`Expected HH:MM, got "${s}"`);
  const h = +m[1]!, mi = +m[2]!;
  if (h > 23 || mi > 59) throw new Error(`Invalid time: ${s}`);
  return { h, m: mi };
}

/** Translate any schedule type to a cron spec (null for once / interval). */
export function scheduleToCron(type: ScheduleType, spec: string): CronSpec | null {
  switch (type) {
    case "daily": {
      const { h, m } = parseHHMM(spec);
      return parseCron(`${m} ${h} * * *`);
    }
    case "weekly": {
      // "DOW HH:MM" — DOW 0-7 (0/7 = Sunday) or SUN..SAT; also "DOW HH MM".
      const parts = spec.trim().split(/\s+/);
      const dow = parts[0] ?? "";
      const time = parts.length === 3 ? `${parts[1]}:${parts[2]}` : parts[1] ?? "";
      const { h, m } = parseHHMM(time);
      return parseCron(`${m} ${h} * * ${dow}`);
    }
    case "cron":
      return parseCron(spec);
    default:
      return null;
  }
}

export function parseIntervalSeconds(spec: string): number {
  const m = spec.trim().match(/^(\d+)\s*([smhd]?)$/i);
  if (!m) throw new Error(`Interval must look like 300, 30m, 2h or 1d (got "${spec}")`);
  const mult = { "": 1, s: 1, m: 60, h: 3600, d: 86400 }[m[2]!.toLowerCase() as "" | "s" | "m" | "h" | "d"];
  const sec = +m[1]! * mult;
  if (sec < 60) throw new Error("Interval must be at least 60 seconds");
  return sec;
}

/** Validate a schedule and compute its next run after `from`. Throws a
 *  user-facing error for an invalid spec. Returns null when it never runs again. */
export function computeNextRun(
  sched: { type: string; spec: string; timezone?: string | null; lastRun?: Date | null },
  from: Date = new Date(),
): Date | null {
  const tz = sched.timezone || "UTC";
  assertTimeZone(tz);
  switch (sched.type as ScheduleType) {
    case "once": {
      const at = new Date(sched.spec);
      if (Number.isNaN(at.getTime())) throw new Error("Once schedule needs an ISO date-time");
      return sched.lastRun ? null : at;
    }
    case "interval": {
      const sec = parseIntervalSeconds(sched.spec);
      const base = sched.lastRun ? sched.lastRun.getTime() : from.getTime();
      let next = base + sec * 1000;
      if (next <= from.getTime()) next = from.getTime() + sec * 1000; // skip missed runs
      return new Date(next);
    }
    case "daily":
    case "weekly":
    case "cron":
      return nextCronRun(scheduleToCron(sched.type as ScheduleType, sched.spec)!, from, tz);
    default:
      throw new Error(`Unknown schedule type: ${sched.type}`);
  }
}
