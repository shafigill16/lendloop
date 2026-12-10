import { afterEach, expect, test, vi } from "vitest";
import { initTest } from "../test.setup";
import { expectFail, signUp } from "../test.helpers";
import { enforceLimit } from "./limits";

afterEach(() => {
  vi.useRealTimers();
});

// A fixed window of one hour starts at a random moment, so the clock is frozen to keep the
// window from rolling over in the middle of a test.
function freezeClock(iso: string) {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(iso));
}

test.each([
  { name: "createTool", perHour: 10 },
  { name: "requestLoan", perHour: 20 },
  { name: "runReminders", perHour: 6 },
] as const)(
  "$name allows $perHour an hour per user, then refuses and says how long to wait",
  async ({ name, perHour }) => {
    freezeClock("2026-12-09T12:00:00Z");
    const t = initTest();
    const ada = await signUp(t, { subject: "user_ada", name: "Ada Lovelace" });
    const grace = await signUp(t, { subject: "user_grace", name: "Grace Hopper" });

    for (let i = 0; i < perHour; i++) {
      await t.run((ctx) => enforceLimit(ctx, name, ada.userId));
    }
    const message = await expectFail(
      t.run((ctx) => enforceLimit(ctx, name, ada.userId)),
      "RATE_LIMITED",
    );
    expect(message).toMatch(/Try again in \d+ minutes?\./);

    // The limit is per user...
    await t.run((ctx) => enforceLimit(ctx, name, grace.userId));

    // ...and it ends with the hour.
    freezeClock("2026-12-09T13:00:01Z");
    await t.run((ctx) => enforceLimit(ctx, name, ada.userId));
  },
);

test("the two limits are counted separately", async () => {
  freezeClock("2026-12-09T12:00:00Z");
  const t = initTest();
  const { userId } = await signUp(t, { subject: "user_ada", name: "Ada Lovelace" });

  for (let i = 0; i < 10; i++) {
    await t.run((ctx) => enforceLimit(ctx, "createTool", userId));
  }
  await expectFail(
    t.run((ctx) => enforceLimit(ctx, "createTool", userId)),
    "RATE_LIMITED",
  );

  // Out of listings for the hour, but still free to ask to borrow.
  await t.run((ctx) => enforceLimit(ctx, "requestLoan", userId));
});
