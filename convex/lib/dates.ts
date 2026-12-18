import { LIMITS } from "./constants";

// A calendar day written "YYYY-MM-DD", in UTC. The end day of a range counts as inside it.
// Every calculation here goes through UTC milliseconds or compares the strings directly, so
// the machine's time zone (and daylight saving) can never move a day.
export type DateOnly = string;

const DAY_MS = 86_400_000;
const SHAPE = /^\d{4}-\d{2}-\d{2}$/;

// Milliseconds at 00:00 UTC on that day. Date.UTC would read the years 0-99 as 1900-1999,
// so the year goes through setUTCFullYear instead.
function toUtcMs(d: DateOnly): number {
  const date = new Date(0);
  date.setUTCFullYear(
    Number(d.slice(0, 4)),
    Number(d.slice(5, 7)) - 1,
    Number(d.slice(8, 10)),
  );
  return date.getTime();
}

function fromUtcMs(ms: number): DateOnly {
  return new Date(ms).toISOString().slice(0, 10);
}

export function isDateOnly(s: string): boolean {
  // A day that does not exist rolls over into the next month (2026-02-30 becomes
  // 2026-03-02), so only a real date reads back as the same text.
  return SHAPE.test(s) && fromUtcMs(toUtcMs(s)) === s;
}

export function todayUtc(nowMs: number): DateOnly {
  return fromUtcMs(nowMs);
}

export function addDays(d: DateOnly, n: number): DateOnly {
  return fromUtcMs(toUtcMs(d) + n * DAY_MS);
}

// Whole days from `from` to `to`: positive when `to` is later, zero for the same day, negative when
// `to` is earlier. Neither day is counted twice (see daysInclusive for that).
export function daysBetween(from: DateOnly, to: DateOnly): number {
  return (toUtcMs(to) - toUtcMs(from)) / DAY_MS;
}

// Both days count: the same day twice is 1. Zero or less when end is before start.
export function daysInclusive(start: DateOnly, end: DateOnly): number {
  return (toUtcMs(end) - toUtcMs(start)) / DAY_MS + 1;
}

// Zero-padded YYYY-MM-DD sorts as text in the same order as the calendar.
export function rangesOverlap(
  a: { startDate: DateOnly; endDate: DateOnly },
  b: { startDate: DateOnly; endDate: DateOnly },
): boolean {
  return a.startDate <= b.endDate && b.startDate <= a.endDate;
}

// null when the range can be requested, otherwise the reason to show the borrower.
export function checkRequestRange(
  start: DateOnly,
  end: DateOnly,
  today: DateOnly,
): string | null {
  // Checked here too, so text that skipped the form's date picker cannot slip through the
  // comparisons below.
  if (!isDateOnly(start) || !isDateOnly(end)) {
    return "Dates must be real calendar dates written as YYYY-MM-DD.";
  }
  if (start < today) return "Start date can't be in the past.";
  if (start > addDays(today, LIMITS.maxLeadDays)) {
    return `Start date can't be more than ${LIMITS.maxLeadDays} days from today.`;
  }
  if (end < start) return "End date can't be before the start date.";
  if (daysInclusive(start, end) > LIMITS.loanMaxDays) {
    return `A loan can last at most ${LIMITS.loanMaxDays} days.`;
  }
  return null;
}
