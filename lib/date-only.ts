import type { Availability } from "@/convex/lib/availability";
import { LIMITS } from "@/convex/lib/constants";
import {
  addDays,
  daysInclusive,
  isDateOnly,
  todayUtc,
  type DateOnly,
} from "@/convex/lib/dates";

// The browser's side of the calendar-day text the server uses ("YYYY-MM-DD"). A day is picked
// on the person's own calendar, so it is read with the local getters. Never toISOString(): that
// reads the day in UTC, which is the day before for anyone ahead of UTC just after midnight.

const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

const pad = (n: number, width: number) => String(n).padStart(width, "0");

// The day `d` falls on for the person using this browser.
export function toDateOnly(d: Date): DateOnly {
  return `${pad(d.getFullYear(), 4)}-${pad(d.getMonth() + 1, 2)}-${pad(d.getDate(), 2)}`;
}

// Midnight at the start of that day on the person's own calendar: the date the day picker works
// in. toDateOnly reads it back as the same day.
export function fromDateOnly(d: DateOnly): Date {
  return new Date(
    Number(d.slice(0, 4)),
    Number(d.slice(5, 7)) - 1,
    Number(d.slice(8, 10)),
  );
}

// "5 Dec" and "21 Dec 2026" are written from the text itself, with no Date and no locale, so no
// time zone and no browser can change them. Text that is not a real day comes back unchanged.
function dayAndMonth(d: DateOnly): string | null {
  if (!isDateOnly(d)) return null;
  return `${Number(d.slice(8, 10))} ${MONTHS[Number(d.slice(5, 7)) - 1]}`;
}

export function formatDateOnly(d: DateOnly): string {
  const short = dayAndMonth(d);
  return short === null ? d : `${short} ${d.slice(0, 4)}`;
}

// A moment, such as when an entry was logged, written on the viewer's own clock and calendar:
// "9 Dec 2026, 15:45". It is built from the local parts and the same month names as above, so
// the browser's language cannot change its shape ("Sept", 12-hour time, day and month swapped).
// `ms` is milliseconds since 1970, which is what the server stores; the fraction is ignored.
export function formatDateTime(ms: number): string {
  const d = new Date(ms);
  return `${formatDateOnly(toDateOnly(d))}, ${pad(d.getHours(), 2)}:${pad(d.getMinutes(), 2)}`;
}

// "21 Dec 2026" for a single day, "21 Dec 2026 to 24 Dec 2026" for several.
export function formatDateRange(start: DateOnly, end: DateOnly): string {
  return start === end
    ? formatDateOnly(start)
    : `${formatDateOnly(start)} to ${formatDateOnly(end)}`;
}

// The range and how long it is, counting both ends: "21 Dec 2026 to 24 Dec 2026 (4 days)".
// Without a real day at each end there is nothing to count, so only the range is written.
export function describeDays(start: DateOnly, end: DateOnly): string {
  const range = formatDateRange(start, end);
  if (!isDateOnly(start) || !isDateOnly(end)) return range;
  const count = daysInclusive(start, end);
  return `${range} (${count} ${count === 1 ? "day" : "days"})`;
}

function formatShort(d: DateOnly): string {
  return dayAndMonth(d) ?? d;
}

// What the availability badge says. Overdue is an approved loan that is past its last day and
// has not been marked returned.
export function availabilityLabel(a: Availability): string {
  switch (a.kind) {
    case "available":
      return "Available";
    case "on_loan":
      return a.overdue
        ? `Overdue since ${formatShort(a.until)}`
        : `On loan until ${formatShort(a.until)}`;
    case "booked":
      return `Booked from ${formatShort(a.from)}`;
  }
}

// The first day a request can start. The server counts "today" in UTC while the borrower reads
// their own clock, and the two can name different days. The later of them is never refused as
// past by the server, and is never a day that is already over where the borrower is.
export function firstRequestDay(now: Date): DateOnly {
  const local = toDateOnly(now);
  const utc = todayUtc(now.getTime());
  return local > utc ? local : utc;
}

// The last day a request can start. The server counts the days ahead from today in UTC, so this
// does too, wherever the borrower is: the day picker never offers a start the server would refuse.
export function lastRequestDay(now: Date): DateOnly {
  return addDays(todayUtc(now.getTime()), LIMITS.maxLeadDays);
}

// The days a request covers, from what the day picker holds. The picker holds only a first day
// until a last one is picked, and that asks for the one day. null while nothing is picked.
export function requestedDays(
  range: { from?: Date; to?: Date } | undefined,
): { startDate: DateOnly; endDate: DateOnly } | null {
  if (range?.from === undefined) return null;
  const startDate = toDateOnly(range.from);
  return {
    startDate,
    endDate: range.to === undefined ? startDate : toDateOnly(range.to),
  };
}

// Whether the day picker should grey out `day`: days before `firstDay`, and days after `lastDay`
// while a start is being chosen. Once a first day is picked (`picked`), the days that would make
// the loan longer than the limit are greyed out instead. Both ends count, in either order, so a
// last day chosen before the first is held to the same limit. `lastDay` limits only the start of a
// loan, so a loan that starts on it may still run past it.
export function isDayDisabled(
  day: Date,
  firstDay: DateOnly,
  picked: DateOnly | null,
  lastDay: DateOnly,
): boolean {
  const label = toDateOnly(day);
  if (label < firstDay) return true;
  if (picked === null) return label > lastDay;
  const [from, to] = label < picked ? [label, picked] : [picked, label];
  return daysInclusive(from, to) > LIMITS.loanMaxDays;
}
