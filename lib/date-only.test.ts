// The borrower's own clock decides which day they meant, so these tests run in Pakistan time
// (UTC+5). Node applies a TZ set at runtime. Anything that goes through toISOString() reads
// the day in UTC, and in this zone that is the day before for the first five hours of a day.
process.env.TZ = "Asia/Karachi";

import { describe, expect, test } from "vitest";
import { addDays, checkRequestRange, todayUtc } from "@/convex/lib/dates";
import {
  availabilityLabel,
  describeDays,
  firstRequestDay,
  formatDateOnly,
  formatDateRange,
  formatDateTime,
  fromDateOnly,
  isDayDisabled,
  lastRequestDay,
  requestedDays,
  toDateOnly,
} from "./date-only";

// Runs `fn` with the process in another time zone, then puts Pakistan time back.
function inZone<T>(zone: string, fn: () => T): T {
  process.env.TZ = zone;
  try {
    return fn();
  } finally {
    process.env.TZ = "Asia/Karachi";
  }
}

describe("time zone for these tests", () => {
  // If TZ were ignored (a CI machine in UTC, say) the tests below would pass for the wrong
  // reason. This one fails loudly instead: 00:30 on the 21st here is still the 20th in UTC.
  test("is Pakistan time, five hours ahead of UTC", () => {
    const justAfterMidnight = new Date(2026, 11, 21, 0, 30);
    expect(justAfterMidnight.getDate()).toBe(21);
    expect(justAfterMidnight.toISOString().slice(0, 10)).toBe("2026-12-20");
  });
});

describe("toDateOnly", () => {
  // Picking 21 Dec just after midnight must say the 21st, not the 20th, although in UTC it is still
  // the 20th.
  test("reads the day on the person's own calendar, not in UTC", () => {
    expect(toDateOnly(new Date(2026, 11, 21, 0, 30))).toBe("2026-12-21");
  });

  test("is the same day all day long", () => {
    expect(toDateOnly(new Date(2026, 11, 21, 0, 0))).toBe("2026-12-21");
    expect(toDateOnly(new Date(2026, 11, 21, 12, 0))).toBe("2026-12-21");
    expect(toDateOnly(new Date(2026, 11, 21, 23, 59, 59, 999))).toBe(
      "2026-12-21",
    );
  });

  test("pads months and days to two digits", () => {
    expect(toDateOnly(new Date(2026, 0, 5, 9, 0))).toBe("2026-01-05");
    expect(toDateOnly(new Date(2027, 8, 9, 9, 0))).toBe("2027-09-09");
  });

  test("steps over month and year ends", () => {
    expect(toDateOnly(new Date(2026, 11, 31, 23, 30))).toBe("2026-12-31");
    expect(toDateOnly(new Date(2027, 0, 1, 0, 30))).toBe("2027-01-01");
    expect(toDateOnly(new Date(2028, 1, 29, 0, 30))).toBe("2028-02-29");
  });
});

describe("fromDateOnly", () => {
  test("is midnight on that day on the person's own calendar", () => {
    const d = fromDateOnly("2026-12-21");
    expect([d.getFullYear(), d.getMonth(), d.getDate()]).toEqual([2026, 11, 21]);
    expect([d.getHours(), d.getMinutes()]).toEqual([0, 0]);
  });

  test("reads back as the same day", () => {
    for (const day of ["2026-01-01", "2026-12-21", "2028-02-29", "2026-12-31"]) {
      expect(toDateOnly(fromDateOnly(day))).toBe(day);
    }
  });
});

describe("formatDateOnly", () => {
  test("writes the day, short month and year", () => {
    expect(formatDateOnly("2026-12-21")).toBe("21 Dec 2026");
  });

  test("drops the leading zero of the day", () => {
    expect(formatDateOnly("2026-12-05")).toBe("5 Dec 2026");
    expect(formatDateOnly("2027-01-01")).toBe("1 Jan 2027");
  });

  // Some locales write September as "Sept"; the labels here do not depend on a locale.
  test("names every month the same way everywhere", () => {
    const names = Array.from({ length: 12 }, (_, i) =>
      formatDateOnly(`2026-${String(i + 1).padStart(2, "0")}-15`),
    );
    expect(names).toEqual([
      "15 Jan 2026",
      "15 Feb 2026",
      "15 Mar 2026",
      "15 Apr 2026",
      "15 May 2026",
      "15 Jun 2026",
      "15 Jul 2026",
      "15 Aug 2026",
      "15 Sep 2026",
      "15 Oct 2026",
      "15 Nov 2026",
      "15 Dec 2026",
    ]);
  });

  // The text is a calendar day, not a moment, so no time zone can move it.
  test("gives the same answer in any time zone", () => {
    for (const zone of ["Asia/Karachi", "America/Los_Angeles", "Pacific/Kiritimati"]) {
      expect(inZone(zone, () => formatDateOnly("2026-12-21"))).toBe("21 Dec 2026");
    }
  });

  test("hands back text that is not a real day as it came", () => {
    expect(formatDateOnly("2026-02-30")).toBe("2026-02-30");
    expect(formatDateOnly("soon")).toBe("soon");
  });
});

describe("formatDateTime", () => {
  // 10:45 in UTC is 15:45 in Pakistan.
  const moment = Date.UTC(2026, 11, 9, 10, 45);

  test("writes the day and the time of day on the person's own clock", () => {
    expect(formatDateTime(moment)).toBe("9 Dec 2026, 15:45");
  });

  // 20:30 in UTC on the 20th is half past one in the morning of the 21st in Pakistan: the day
  // is the viewer's day too.
  test("moves to the viewer's next day when their clock has passed midnight", () => {
    expect(formatDateTime(Date.UTC(2026, 11, 20, 20, 30))).toBe(
      "21 Dec 2026, 01:30",
    );
  });

  test("pads the hour and the minute, and counts the hours to 24", () => {
    expect(formatDateTime(new Date(2026, 0, 5, 9, 5).getTime())).toBe(
      "5 Jan 2026, 09:05",
    );
    expect(formatDateTime(new Date(2026, 0, 5, 0, 0).getTime())).toBe(
      "5 Jan 2026, 00:00",
    );
    expect(formatDateTime(new Date(2026, 0, 5, 23, 59).getTime())).toBe(
      "5 Jan 2026, 23:59",
    );
  });

  // The server's creation times carry a fraction of a millisecond.
  test("ignores the fraction of a millisecond", () => {
    expect(formatDateTime(moment + 0.789)).toBe("9 Dec 2026, 15:45");
  });

  test("gives each viewer their own zone", () => {
    expect(inZone("America/Los_Angeles", () => formatDateTime(moment))).toBe(
      "9 Dec 2026, 02:45",
    );
    expect(inZone("UTC", () => formatDateTime(moment))).toBe(
      "9 Dec 2026, 10:45",
    );
  });

  // Some locales write September as "Sept" and some put the day after the month.
  test("words a September day the same way as every other date", () => {
    expect(formatDateTime(new Date(2026, 8, 3, 8, 0).getTime())).toBe(
      "3 Sep 2026, 08:00",
    );
  });
});

describe("formatDateRange", () => {
  test("writes a single day once", () => {
    expect(formatDateRange("2026-12-21", "2026-12-21")).toBe("21 Dec 2026");
  });

  test("runs from the first day to the last", () => {
    expect(formatDateRange("2026-12-21", "2026-12-24")).toBe(
      "21 Dec 2026 to 24 Dec 2026",
    );
  });

  test("keeps both years across the new year", () => {
    expect(formatDateRange("2026-12-30", "2027-01-02")).toBe(
      "30 Dec 2026 to 2 Jan 2027",
    );
  });

  test("hands back text that is not a real day as it came", () => {
    expect(formatDateRange("soon", "later")).toBe("soon to later");
  });
});

describe("describeDays", () => {
  test("counts both ends, so one day is 1", () => {
    expect(describeDays("2026-12-21", "2026-12-21")).toBe("21 Dec 2026 (1 day)");
    expect(describeDays("2026-12-21", "2026-12-24")).toBe(
      "21 Dec 2026 to 24 Dec 2026 (4 days)",
    );
  });

  test("counts across a month end and a leap day", () => {
    expect(describeDays("2026-12-30", "2027-01-02")).toBe(
      "30 Dec 2026 to 2 Jan 2027 (4 days)",
    );
    expect(describeDays("2028-02-28", "2028-03-01")).toBe(
      "28 Feb 2028 to 1 Mar 2028 (3 days)",
    );
  });

  test("leaves the count off for text that is not a real day", () => {
    expect(describeDays("2026-02-30", "2026-03-02")).toBe(
      "2026-02-30 to 2 Mar 2026",
    );
  });
});

describe("availabilityLabel", () => {
  test("available", () => {
    expect(availabilityLabel({ kind: "available" })).toBe("Available");
  });

  test("on loan until its last day", () => {
    expect(
      availabilityLabel({ kind: "on_loan", until: "2026-12-12", overdue: false }),
    ).toBe("On loan until 12 Dec");
  });

  test("overdue since its last day", () => {
    expect(
      availabilityLabel({ kind: "on_loan", until: "2026-12-05", overdue: true }),
    ).toBe("Overdue since 5 Dec");
  });

  test("booked from the day the next loan starts", () => {
    expect(availabilityLabel({ kind: "booked", from: "2026-12-12" })).toBe(
      "Booked from 12 Dec",
    );
  });
});

// The server counts "today" in UTC. The calendar offers the later of that and the borrower's
// own date, so it never offers a day the server refuses as past, nor one that is already over
// where the borrower is.
describe("firstRequestDay", () => {
  test("east of UTC, just after local midnight, it is the borrower's own day", () => {
    // 00:30 on the 21st in Pakistan; it is still the 20th in UTC.
    expect(firstRequestDay(new Date(2026, 11, 21, 0, 30))).toBe("2026-12-21");
  });

  test("when both clocks agree, that day", () => {
    expect(firstRequestDay(new Date(2026, 11, 21, 12, 0))).toBe("2026-12-21");
  });

  test("west of UTC, in the evening, it is the server's day", () => {
    inZone("America/Los_Angeles", () => {
      // 19:00 on the 20th in Los Angeles; it is already the 21st in UTC.
      const evening = new Date(Date.UTC(2026, 11, 21, 3, 0));
      expect(evening.getDate()).toBe(20);
      expect(toDateOnly(evening)).toBe("2026-12-20");
      expect(firstRequestDay(evening)).toBe("2026-12-21");
    });
  });
});

// A request can start up to 365 days from today, and the server counts that from the UTC day. The
// calendar's last day is worked out the same way, so it offers the last day the server accepts and
// not one more.
describe("lastRequestDay", () => {
  test("is 365 days after today in UTC, not on the borrower's own calendar", () => {
    // 00:30 on 21 Dec in Pakistan; it is still the 20th in UTC.
    expect(lastRequestDay(new Date(2026, 11, 21, 0, 30))).toBe("2027-12-20");
  });

  test("is the same for a borrower west of UTC in the evening", () => {
    inZone("America/Los_Angeles", () => {
      // 19:00 on the 20th in Los Angeles; it is already the 21st in UTC.
      expect(lastRequestDay(new Date(Date.UTC(2026, 11, 21, 3, 0)))).toBe(
        "2027-12-21",
      );
    });
  });

  test("is the last day the server accepts, whatever the hour", () => {
    for (const now of [
      Date.UTC(2026, 11, 20, 23, 59),
      Date.UTC(2026, 11, 21, 0, 0),
      Date.UTC(2026, 11, 21, 12, 0),
      Date.UTC(2028, 1, 28, 20, 30),
    ]) {
      const last = lastRequestDay(new Date(now));
      const today = todayUtc(now);
      expect(checkRequestRange(last, last, today)).toBeNull();
      const after = addDays(last, 1);
      expect(checkRequestRange(after, after, today)).not.toBeNull();
    }
  });
});

describe("requestedDays", () => {
  test("nothing picked, nothing requested", () => {
    expect(requestedDays(undefined)).toBeNull();
    expect(requestedDays({ from: undefined })).toBeNull();
  });

  // The day picker holds only a first day until a last one is picked.
  test("a first day on its own asks for that one day", () => {
    expect(requestedDays({ from: new Date(2026, 11, 21) })).toEqual({
      startDate: "2026-12-21",
      endDate: "2026-12-21",
    });
  });

  test("a range runs from its first day to its last, on the person's own calendar", () => {
    expect(
      requestedDays({
        from: new Date(2026, 11, 21, 0, 30),
        to: new Date(2026, 11, 24, 0, 30),
      }),
    ).toEqual({ startDate: "2026-12-21", endDate: "2026-12-24" });
  });
});

describe("isDayDisabled", () => {
  const first = "2026-12-21";
  const last = "2027-12-20";
  const on = (day: string) => fromDateOnly(day);

  test("days before the first day a request can start are off", () => {
    expect(isDayDisabled(on("2026-12-20"), first, null, last)).toBe(true);
    expect(isDayDisabled(on("2026-12-21"), first, null, last)).toBe(false);
    expect(isDayDisabled(on("2027-06-01"), first, null, last)).toBe(false);
  });

  test("days after the last day a request can start are off", () => {
    expect(isDayDisabled(on("2027-12-20"), first, null, last)).toBe(false);
    expect(isDayDisabled(on("2027-12-21"), first, null, last)).toBe(true);
    expect(isDayDisabled(on("2028-06-01"), first, null, last)).toBe(true);
  });

  // The limit is on when a loan starts, so a loan that starts on the last day still runs its 30.
  test("once a first day is picked, the end of the loan may fall after the last start day", () => {
    expect(isDayDisabled(on("2028-01-18"), first, last, last)).toBe(false);
    expect(isDayDisabled(on("2028-01-19"), first, last, last)).toBe(true);
  });

  test("once a first day is picked, a loan can last 30 days, counting both ends", () => {
    expect(isDayDisabled(on("2027-01-19"), first, "2026-12-21", last)).toBe(false);
    expect(isDayDisabled(on("2027-01-20"), first, "2026-12-21", last)).toBe(true);
  });

  test("a last day picked before the first counts the same way", () => {
    const picked = "2027-03-01";
    expect(isDayDisabled(on(addDays(picked, -29)), first, picked, last)).toBe(false);
    expect(isDayDisabled(on(addDays(picked, -30)), first, picked, last)).toBe(true);
  });

  test("the picked day stays on, so a one-day loan can be asked for", () => {
    expect(isDayDisabled(on("2026-12-21"), first, "2026-12-21", last)).toBe(false);
  });

  test("reads the day on the person's own calendar", () => {
    // 00:30 on the 21st in Pakistan is still the 20th in UTC.
    expect(isDayDisabled(new Date(2026, 11, 21, 0, 30), first, null, last)).toBe(
      false,
    );
    expect(isDayDisabled(new Date(2026, 11, 20, 23, 30), first, null, last)).toBe(
      true,
    );
  });
});
