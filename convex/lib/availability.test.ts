import { describe, expect, test } from "vitest";
import { computeAvailability } from "./availability";

const T = "2026-12-10";

describe("computeAvailability", () => {
  test("a tool with no active loan is available", () => {
    expect(computeAvailability([], T)).toEqual({ kind: "available" });
  });

  test("a loan that has started is on loan until its end date", () => {
    expect(
      computeAvailability([{ startDate: "2026-12-08", endDate: "2026-12-12" }], T),
    ).toEqual({ kind: "on_loan", until: "2026-12-12", overdue: false });
  });

  test("a loan past its end date and not returned is on loan and overdue", () => {
    expect(
      computeAvailability([{ startDate: "2026-12-01", endDate: "2026-12-05" }], T),
    ).toEqual({ kind: "on_loan", until: "2026-12-05", overdue: true });
  });

  test("a loan starting today is already on loan", () => {
    expect(
      computeAvailability([{ startDate: T, endDate: "2026-12-11" }], T),
    ).toEqual({ kind: "on_loan", until: "2026-12-11", overdue: false });
  });

  test("a loan is not overdue on its end date, only the day after", () => {
    const loan = [{ startDate: "2026-12-08", endDate: T }];
    expect(computeAvailability(loan, T)).toEqual({
      kind: "on_loan",
      until: T,
      overdue: false,
    });
    expect(computeAvailability(loan, "2026-12-11")).toEqual({
      kind: "on_loan",
      until: T,
      overdue: true,
    });
  });

  test("a future loan means booked, from the earliest start", () => {
    expect(
      computeAvailability(
        [
          { startDate: "2026-12-15", endDate: "2026-12-16" },
          { startDate: "2026-12-12", endDate: "2026-12-13" },
        ],
        T,
      ),
    ).toEqual({ kind: "booked", from: "2026-12-12" });
  });

  test("on loan wins over a later booking", () => {
    expect(
      computeAvailability(
        [
          { startDate: "2026-12-15", endDate: "2026-12-16" },
          { startDate: "2026-12-08", endDate: "2026-12-12" },
        ],
        T,
      ),
    ).toEqual({ kind: "on_loan", until: "2026-12-12", overdue: false });
  });

  test("an unreturned overdue loan is reported even after the next loan has started", () => {
    const overdue = { startDate: "2026-12-01", endDate: "2026-12-05" };
    const current = { startDate: "2026-12-08", endDate: "2026-12-12" };
    const expected = { kind: "on_loan", until: "2026-12-05", overdue: true };
    expect(computeAvailability([overdue, current], T)).toEqual(expected);
    expect(computeAvailability([current, overdue], T)).toEqual(expected);
  });

  test("does not reorder the list it is given", () => {
    const loans = [
      { startDate: "2026-12-15", endDate: "2026-12-16" },
      { startDate: "2026-12-12", endDate: "2026-12-13" },
    ];
    computeAvailability(loans, T);
    expect(loans.map((loan) => loan.startDate)).toEqual([
      "2026-12-15",
      "2026-12-12",
    ]);
  });
});
