import { describe, expect, test } from "vitest";
import {
  addDays,
  checkRequestRange,
  daysBetween,
  daysInclusive,
  isDateOnly,
  rangesOverlap,
  todayUtc,
} from "./dates";

describe("todayUtc", () => {
  test("is the UTC calendar day", () => {
    expect(todayUtc(Date.UTC(2026, 11, 20, 23, 30))).toBe("2026-12-20");
  });

  test("turns over exactly at UTC midnight", () => {
    const midnight = Date.UTC(2026, 11, 21);
    expect(todayUtc(midnight - 1)).toBe("2026-12-20");
    expect(todayUtc(midnight)).toBe("2026-12-21");
  });
});

describe("isDateOnly", () => {
  test("accepts real calendar dates", () => {
    expect(isDateOnly("2026-12-09")).toBe(true);
    expect(isDateOnly("2028-02-29")).toBe(true);
    expect(isDateOnly("2000-02-29")).toBe(true);
    // Date.UTC alone would read the year 50 as 1950.
    expect(isDateOnly("0050-06-15")).toBe(true);
  });

  test("rejects days that do not exist", () => {
    expect(isDateOnly("2026-02-30")).toBe(false);
    expect(isDateOnly("2026-02-29")).toBe(false);
    expect(isDateOnly("2100-02-29")).toBe(false);
    expect(isDateOnly("2026-04-31")).toBe(false);
    expect(isDateOnly("2026-12-32")).toBe(false);
    expect(isDateOnly("2026-12-00")).toBe(false);
    expect(isDateOnly("2026-13-01")).toBe(false);
    expect(isDateOnly("2026-00-10")).toBe(false);
  });

  test("rejects anything that is not exactly YYYY-MM-DD", () => {
    for (const s of [
      "",
      "2026-1-5",
      "26-12-09",
      "2026/12/09",
      "2026-12-09T00:00:00Z",
      " 2026-12-09",
      "2026-12-09 ",
      "2026-12-09\n",
      "tomorrow",
    ]) {
      expect(isDateOnly(s)).toBe(false);
    }
  });
});

describe("addDays", () => {
  test("adds days within a month", () => {
    expect(addDays("2026-12-10", 0)).toBe("2026-12-10");
    expect(addDays("2026-12-10", 29)).toBe("2027-01-08");
  });

  test("rolls over month and year ends", () => {
    expect(addDays("2026-12-30", 3)).toBe("2027-01-02");
    expect(addDays("2026-02-27", 2)).toBe("2026-03-01");
  });

  test("knows leap years", () => {
    expect(addDays("2028-02-27", 2)).toBe("2028-02-29");
    expect(addDays("2028-02-28", 2)).toBe("2028-03-01");
  });

  test("subtracts with a negative count", () => {
    expect(addDays("2027-01-01", -1)).toBe("2026-12-31");
  });

  test("is not thrown off by daylight-saving changes", () => {
    expect(addDays("2026-03-28", 1)).toBe("2026-03-29");
    expect(addDays("2026-03-29", 1)).toBe("2026-03-30");
    expect(addDays("2026-10-25", 1)).toBe("2026-10-26");
  });
});

describe("daysBetween", () => {
  test("is zero for the same day and positive when the second day is later", () => {
    expect(daysBetween("2026-12-10", "2026-12-10")).toBe(0);
    expect(daysBetween("2026-12-10", "2026-12-11")).toBe(1);
    expect(daysBetween("2026-12-10", "2026-12-24")).toBe(14);
  });

  test("is negative when the second day is earlier", () => {
    expect(daysBetween("2026-12-11", "2026-12-10")).toBe(-1);
  });

  test("crosses a month end and a year end", () => {
    expect(daysBetween("2026-11-30", "2026-12-01")).toBe(1);
    expect(daysBetween("2026-12-25", "2027-01-08")).toBe(14);
  });

  test("counts a leap day", () => {
    expect(daysBetween("2028-02-28", "2028-03-01")).toBe(2);
    expect(daysBetween("2026-02-28", "2026-03-01")).toBe(1);
  });

  test("is not thrown off by daylight-saving changes", () => {
    expect(daysBetween("2026-03-28", "2026-03-30")).toBe(2);
    expect(daysBetween("2026-10-24", "2026-10-26")).toBe(2);
  });
});

describe("daysInclusive", () => {
  test("counts both the first and the last day", () => {
    expect(daysInclusive("2026-12-10", "2026-12-10")).toBe(1);
    expect(daysInclusive("2026-12-10", "2026-12-12")).toBe(3);
    expect(daysInclusive("2026-12-10", "2027-01-08")).toBe(30);
  });

  test("counts a leap day", () => {
    expect(daysInclusive("2028-02-28", "2028-03-01")).toBe(3);
    expect(daysInclusive("2026-02-28", "2026-03-01")).toBe(2);
  });

  test("is not thrown off by daylight-saving changes", () => {
    expect(daysInclusive("2026-03-28", "2026-03-30")).toBe(3);
    expect(daysInclusive("2026-10-24", "2026-10-26")).toBe(3);
  });
});

describe("rangesOverlap", () => {
  test("ranges that share an end day overlap (the end date is inclusive)", () => {
    expect(
      rangesOverlap(
        { startDate: "2026-12-10", endDate: "2026-12-12" },
        { startDate: "2026-12-12", endDate: "2026-12-14" },
      ),
    ).toBe(true);
  });

  test("back-to-back ranges with a free day between do not overlap", () => {
    expect(
      rangesOverlap(
        { startDate: "2026-12-10", endDate: "2026-12-11" },
        { startDate: "2026-12-12", endDate: "2026-12-14" },
      ),
    ).toBe(false);
  });

  test("a range inside another overlaps, whichever way round", () => {
    const outer = { startDate: "2026-12-10", endDate: "2026-12-20" };
    const inner = { startDate: "2026-12-12", endDate: "2026-12-13" };
    expect(rangesOverlap(outer, inner)).toBe(true);
    expect(rangesOverlap(inner, outer)).toBe(true);
  });

  test("one-day ranges overlap only on the same day", () => {
    const day = { startDate: "2026-12-10", endDate: "2026-12-10" };
    expect(rangesOverlap(day, day)).toBe(true);
    expect(
      rangesOverlap(day, { startDate: "2026-12-11", endDate: "2026-12-11" }),
    ).toBe(false);
  });

  test("ranges that are apart do not overlap, whichever way round", () => {
    const earlier = { startDate: "2026-12-10", endDate: "2026-12-11" };
    const later = { startDate: "2026-12-12", endDate: "2026-12-14" };
    expect(rangesOverlap(earlier, later)).toBe(false);
    expect(rangesOverlap(later, earlier)).toBe(false);
  });
});

describe("checkRequestRange", () => {
  const today = "2026-12-10";

  test("refuses a start date in the past", () => {
    expect(checkRequestRange("2026-12-09", "2026-12-10", today)).toMatch(/past/i);
  });

  test("refuses an end date before the start date", () => {
    expect(checkRequestRange("2026-12-12", "2026-12-11", today)).toMatch(/end/i);
  });

  test("refuses a loan longer than 30 days", () => {
    expect(checkRequestRange("2026-12-10", "2027-01-09", today)).toMatch(/30 days/);
  });

  test("allows a loan of exactly 30 days", () => {
    expect(checkRequestRange("2026-12-10", "2027-01-08", today)).toBeNull();
  });

  test("allows starting today, and a one-day loan", () => {
    expect(checkRequestRange("2026-12-10", "2026-12-10", today)).toBeNull();
  });

  // A booking can be made a year ahead, and no further.
  test("allows starting 365 days from today, and refuses the day after", () => {
    expect(checkRequestRange("2027-12-10", "2027-12-10", today)).toBeNull();
    expect(checkRequestRange("2027-12-11", "2027-12-11", today)).toMatch(
      /365 days from today/,
    );
  });

  test("counts the 365 days across a leap day", () => {
    // 2028 has a 29 February, so a year from 10 December 2027 ends on the 9th.
    expect(checkRequestRange("2028-12-09", "2028-12-09", "2027-12-10")).toBeNull();
    expect(checkRequestRange("2028-12-10", "2028-12-10", "2027-12-10")).toMatch(
      /365 days/,
    );
  });

  // The limit is on when the loan starts. A loan that starts on the last day can still run its 30.
  test("lets a loan that starts on the last day run its full length", () => {
    expect(checkRequestRange("2027-12-10", "2028-01-08", today)).toBeNull();
    expect(checkRequestRange("2027-12-10", "2028-01-09", today)).toMatch(/30 days/);
  });

  test("refuses a start that is too far ahead whatever the end is", () => {
    expect(checkRequestRange("2030-01-01", "2030-01-02", today)).toMatch(/365 days/);
    expect(checkRequestRange("2030-01-01", "2029-12-31", today)).not.toBeNull();
  });

  test("refuses text that is not a real date instead of letting it through", () => {
    expect(checkRequestRange("2027-02-30", "2027-03-02", today)).toMatch(/YYYY-MM-DD/);
    expect(checkRequestRange("2026-12-12", "someday", today)).toMatch(/YYYY-MM-DD/);
    expect(checkRequestRange("", "", today)).toMatch(/YYYY-MM-DD/);
  });
});
