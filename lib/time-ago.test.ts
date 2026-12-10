// Past a month a time is written as a date, and that date is the day in UTC, the same day for
// everyone. These tests run in Pakistan time (UTC+5), where the day differs from the UTC day for
// the first five hours of every day, so a date read on the local calendar would be caught.
process.env.TZ = "Asia/Karachi";

import { afterEach, describe, expect, test, vi } from "vitest";
import { formatAgo } from "./time-ago";

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

// Noon on 12 Dec 2026, UTC.
const NOW = Date.UTC(2026, 11, 12, 12, 0, 0);

// What it says of a time `elapsed` milliseconds before NOW.
const ago = (elapsed: number) => formatAgo(NOW - elapsed, NOW);

afterEach(() => {
  vi.useRealTimers();
});

describe("time zone for these tests", () => {
  // If TZ were ignored (a CI machine in UTC, say) the date tests below would pass for the wrong
  // reason. This one fails loudly instead: 23:30 UTC on the 12th is already the 13th here.
  test("is Pakistan time, five hours ahead of UTC", () => {
    const lateInUtc = new Date(Date.UTC(2026, 11, 12, 23, 30));
    expect(lateInUtc.getDate()).toBe(13);
  });
});

describe("formatAgo", () => {
  describe("under a minute", () => {
    test("is just now, from the same moment up to 59 seconds", () => {
      expect(ago(0)).toBe("just now");
      expect(ago(1)).toBe("just now");
      expect(ago(59 * SECOND)).toBe("just now");
      expect(ago(60 * SECOND - 1)).toBe("just now");
    });

    // The server's clock and the viewer's can differ by a little, so a time a moment ahead of now
    // is not an error. It reads as just now, however far ahead it is.
    test("is just now for a time that is ahead of now", () => {
      expect(ago(-1)).toBe("just now");
      expect(ago(-30 * SECOND)).toBe("just now");
      expect(ago(-5 * MINUTE)).toBe("just now");
      expect(ago(-3 * DAY)).toBe("just now");
    });
  });

  describe("minutes", () => {
    test("is 1 minute ago from 60 seconds up to 119", () => {
      expect(ago(60 * SECOND)).toBe("1 minute ago");
      expect(ago(119 * SECOND)).toBe("1 minute ago");
      expect(ago(2 * MINUTE - 1)).toBe("1 minute ago");
    });

    test("counts whole minutes from 2 minutes up to 59", () => {
      expect(ago(120 * SECOND)).toBe("2 minutes ago");
      expect(ago(2 * MINUTE + 59 * SECOND)).toBe("2 minutes ago");
      expect(ago(3 * MINUTE)).toBe("3 minutes ago");
      expect(ago(30 * MINUTE)).toBe("30 minutes ago");
      expect(ago(59 * MINUTE)).toBe("59 minutes ago");
      expect(ago(HOUR - 1)).toBe("59 minutes ago");
    });
  });

  describe("hours", () => {
    test("is 1 hour ago from 60 minutes up to 119", () => {
      expect(ago(60 * MINUTE)).toBe("1 hour ago");
      expect(ago(119 * MINUTE)).toBe("1 hour ago");
      expect(ago(2 * HOUR - 1)).toBe("1 hour ago");
    });

    test("counts whole hours from 2 hours up to 23", () => {
      expect(ago(2 * HOUR)).toBe("2 hours ago");
      expect(ago(2 * HOUR + 59 * MINUTE)).toBe("2 hours ago");
      expect(ago(12 * HOUR)).toBe("12 hours ago");
      expect(ago(23 * HOUR)).toBe("23 hours ago");
      expect(ago(DAY - 1)).toBe("23 hours ago");
    });
  });

  describe("yesterday", () => {
    test("is yesterday from 24 hours up to 47", () => {
      expect(ago(24 * HOUR)).toBe("yesterday");
      expect(ago(30 * HOUR)).toBe("yesterday");
      expect(ago(47 * HOUR)).toBe("yesterday");
      expect(ago(2 * DAY - 1)).toBe("yesterday");
    });

    // It is how long ago, not which calendar day: twenty minutes across midnight is not yesterday.
    test("is how long ago it was, not the calendar day", () => {
      const justAfterMidnight = Date.UTC(2026, 11, 12, 0, 10);
      const justBefore = Date.UTC(2026, 11, 11, 23, 50);
      expect(formatAgo(justBefore, justAfterMidnight)).toBe("20 minutes ago");
      const yesterdayMorning = Date.UTC(2026, 11, 11, 0, 10);
      expect(formatAgo(yesterdayMorning, justAfterMidnight)).toBe("yesterday");
    });
  });

  describe("days", () => {
    test("counts whole days from 2 days up to 30", () => {
      expect(ago(48 * HOUR)).toBe("2 days ago");
      expect(ago(2 * DAY + 23 * HOUR)).toBe("2 days ago");
      expect(ago(3 * DAY)).toBe("3 days ago");
      expect(ago(7 * DAY)).toBe("7 days ago");
      expect(ago(30 * DAY)).toBe("30 days ago");
      expect(ago(31 * DAY - 1)).toBe("30 days ago");
    });
  });

  describe("a month or more", () => {
    test("is the date from 31 days on", () => {
      // 31 days before noon on 12 Dec 2026 is noon on 11 Nov.
      expect(ago(31 * DAY)).toBe("11 Nov 2026");
      expect(ago(32 * DAY)).toBe("10 Nov 2026");
      expect(ago(200 * DAY)).toBe("26 May 2026");
    });

    test("is the date of the time itself, not of now", () => {
      expect(formatAgo(Date.UTC(2025, 5, 3, 9, 0), NOW)).toBe("3 Jun 2025");
      expect(formatAgo(Date.UTC(2025, 5, 3, 9, 0), Date.UTC(2027, 0, 20))).toBe(
        "3 Jun 2025",
      );
    });

    test("leaves the zero off the day and writes the month in three letters", () => {
      expect(formatAgo(Date.UTC(2026, 8, 5, 9, 0), NOW)).toBe("5 Sep 2026");
      expect(formatAgo(Date.UTC(2026, 9, 1, 9, 0), NOW)).toBe("1 Oct 2026");
      expect(formatAgo(Date.UTC(2026, 9, 10, 9, 0), NOW)).toBe("10 Oct 2026");
    });

    test("names every month", () => {
      const names = [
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
      ];
      names.forEach((name, month) => {
        expect(formatAgo(Date.UTC(2025, month, 15, 9, 0), NOW)).toBe(
          `15 ${name} 2025`,
        );
      });
    });

    // The date is the day in UTC. Here the wall clock is five hours ahead, so from 19:00 UTC on
    // the 1st it already says the 2nd, and the date must not follow it.
    test("reads the day in UTC, either side of midnight", () => {
      const at = (day: number, hour: number, minute: number, second = 0) =>
        formatAgo(Date.UTC(2026, 10, day, hour, minute, second), NOW);
      expect(at(1, 18, 59, 59)).toBe("1 Nov 2026");
      expect(at(1, 19, 0)).toBe("1 Nov 2026");
      expect(at(1, 23, 59, 59)).toBe("1 Nov 2026");
      expect(formatAgo(Date.UTC(2026, 10, 1, 23, 59, 59, 999), NOW)).toBe(
        "1 Nov 2026",
      );
      expect(at(2, 0, 0)).toBe("2 Nov 2026");
    });

    test("steps over the end of a year and a leap day", () => {
      expect(formatAgo(Date.UTC(2025, 11, 31, 23, 59), NOW)).toBe(
        "31 Dec 2025",
      );
      expect(formatAgo(Date.UTC(2026, 0, 1, 0, 1), NOW)).toBe("1 Jan 2026");
      expect(formatAgo(Date.UTC(2024, 1, 29, 12, 0), NOW)).toBe("29 Feb 2024");
    });
  });

  // The server's times carry a fraction of a millisecond.
  test("ignores a fraction of a millisecond", () => {
    expect(ago(59_999.5)).toBe("just now");
    expect(ago(60_000.5)).toBe("1 minute ago");
    expect(ago(30 * DAY + 0.5)).toBe("30 days ago");
    expect(formatAgo(Date.UTC(2026, 10, 1, 23, 59, 59) + 0.9, NOW)).toBe(
      "1 Nov 2026",
    );
  });

  // The time is only read against the `now` it is given, never against the machine's clock, so
  // a page can keep its own and every label on it agrees.
  test("does not read the machine's clock", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2000, 0, 1));
    expect(ago(5 * MINUTE)).toBe("5 minutes ago");
    expect(ago(40 * DAY)).toBe("2 Nov 2026");
  });

  test("moves on as now does", () => {
    const at = NOW - 5 * MINUTE;
    expect(formatAgo(at, NOW)).toBe("5 minutes ago");
    expect(formatAgo(at, NOW + HOUR)).toBe("1 hour ago");
  });
});
