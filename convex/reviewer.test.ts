import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api } from "./_generated/api";
import { writeAudit } from "./lib/audit";
import { initTest } from "./test.setup";
import { expectFail, makeAdmin, signUp, type Tester } from "./test.helpers";

// Every test starts at noon UTC on 10 December 2026, and the clock only moves when a test moves it.
const NOW = new Date("2026-12-10T12:00:00Z").getTime();
const SECOND = 1000;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
});

const auditRows = (t: Tester) =>
  t.run((ctx) => ctx.db.query("auditLog").collect());

// The demo account the link signs a visitor in as. It is made an admin by the operator command, never
// by the link, so a test does that the one way there is: it patches the role.
async function demoAdmin(t: Tester) {
  const { as, userId } = await signUp(t, {
    subject: "user_demo",
    name: "Demo Admin",
    email: "demo@lendloop.test",
  });
  await makeAdmin(t, userId);
  return { as, userId };
}

test("recordUse writes one audit row: the admin who used the link, about themselves", async () => {
  const t = initTest();
  const { as, userId } = await demoAdmin(t);

  await as.mutation(api.reviewer.recordUse, {});

  const rows = await auditRows(t);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    actorId: userId,
    action: "reviewer.link_used",
    targetType: "user",
    targetId: userId,
  });
  expect(rows[0].reason).toBeUndefined();
});

// One row a minute is enough to say the link was used. It keeps an admin who calls this over and
// over (the demo account is one) from filling the 100 rows the audit tab shows with rows that all
// say the same, and so from pushing everything else out of view.
test("uses a minute or more apart are separate rows", async () => {
  const t = initTest();
  const { as } = await demoAdmin(t);

  await as.mutation(api.reviewer.recordUse, {});
  vi.setSystemTime(NOW + 61 * SECOND);
  await as.mutation(api.reviewer.recordUse, {});

  expect((await auditRows(t)).map((row) => row.action)).toEqual([
    "reviewer.link_used",
    "reviewer.link_used",
  ]);
});

test("a second use under a minute after the first writes nothing more", async () => {
  const t = initTest();
  const { as } = await demoAdmin(t);

  await as.mutation(api.reviewer.recordUse, {});
  await as.mutation(api.reviewer.recordUse, {});
  vi.setSystemTime(NOW + 59 * SECOND);
  await as.mutation(api.reviewer.recordUse, {});

  expect(await auditRows(t)).toHaveLength(1);
});

test("a flood of calls writes one row", async () => {
  const t = initTest();
  const { as } = await demoAdmin(t);

  for (let call = 0; call < 25; call += 1) {
    vi.setSystemTime(NOW + call * SECOND);
    await as.mutation(api.reviewer.recordUse, {});
  }

  expect(await auditRows(t)).toHaveLength(1);
});

// The minute runs from the newest row, so a call that is skipped does not push the next one back.
test("counts the minute from the newest row", async () => {
  const t = initTest();
  const { as } = await demoAdmin(t);

  await as.mutation(api.reviewer.recordUse, {}); // row 1, at 0 s
  vi.setSystemTime(NOW + 61 * SECOND);
  await as.mutation(api.reviewer.recordUse, {}); // row 2, at 61 s
  vi.setSystemTime(NOW + 100 * SECOND);
  await as.mutation(api.reviewer.recordUse, {}); // 39 s after row 2: skipped
  expect(await auditRows(t)).toHaveLength(2);
  vi.setSystemTime(NOW + 123 * SECOND);
  await as.mutation(api.reviewer.recordUse, {}); // 62 s after row 2: row 3

  expect(await auditRows(t)).toHaveLength(3);
});

test("an admin's recent use does not hold another admin back", async () => {
  const t = initTest();
  const first = await demoAdmin(t);
  const second = await signUp(t, { subject: "user_other", name: "Other Admin" });
  await makeAdmin(t, second.userId);

  await first.as.mutation(api.reviewer.recordUse, {});
  await second.as.mutation(api.reviewer.recordUse, {});

  const rows = await auditRows(t);
  expect(rows.map((row) => row.actorId)).toEqual([first.userId, second.userId]);
});

test("a recent entry for another action by the same admin does not hold it back", async () => {
  const t = initTest();
  const { as, userId } = await demoAdmin(t);
  await t.run((ctx) =>
    writeAudit(ctx, {
      actorId: userId,
      action: "user.trusted",
      targetType: "user",
      targetId: userId,
    }),
  );

  await as.mutation(api.reviewer.recordUse, {});

  expect((await auditRows(t)).map((row) => row.action)).toEqual([
    "user.trusted",
    "reviewer.link_used",
  ]);
});

// Another admin's entry for the link, from the operator's side or anyone's, is not this admin's.
test("a recent entry for the link with no actor does not hold an admin back", async () => {
  const t = initTest();
  const { as } = await demoAdmin(t);
  await t.run((ctx) =>
    writeAudit(ctx, {
      action: "reviewer.link_used",
      targetType: "user",
      targetId: "someone",
    }),
  );

  await as.mutation(api.reviewer.recordUse, {});

  expect(await auditRows(t)).toHaveLength(2);
});

test("a normal user is refused with FORBIDDEN, writes nothing, and does not become an admin", async () => {
  const t = initTest();
  const { as, userId } = await signUp(t, {
    subject: "user_ada",
    name: "Ada Lovelace",
  });

  await expectFail(as.mutation(api.reviewer.recordUse, {}), "FORBIDDEN");

  expect(await auditRows(t)).toEqual([]);
  expect((await t.run((ctx) => ctx.db.get(userId)))?.role).toBe("user");
});

test("someone who is not signed in is refused with NOT_AUTHENTICATED, and nothing is written", async () => {
  const t = initTest();

  await expectFail(t.mutation(api.reviewer.recordUse, {}), "NOT_AUTHENTICATED");

  expect(await auditRows(t)).toEqual([]);
});

// The account is stored when the app first loads after a sign-in. Until then there is no row to
// check the role of, and nothing is written.
test("someone signed in whose account is not stored yet gets USER_NOT_STORED, and nothing is written", async () => {
  const t = initTest();
  const as = t.withIdentity({ subject: "user_new", name: "New Person" });

  await expectFail(as.mutation(api.reviewer.recordUse, {}), "USER_NOT_STORED");

  expect(await auditRows(t)).toEqual([]);
});

// What an admin sees on the audit tab, from the query the tab reads.
test("the admin audit log shows the use, by the demo admin and about the demo admin", async () => {
  const t = initTest();
  const { as } = await demoAdmin(t);

  await as.mutation(api.reviewer.recordUse, {});

  const entries = await as.query(api.admin.auditLog, {});
  expect(entries).toHaveLength(1);
  expect(entries[0]).toMatchObject({
    actorName: "Demo Admin",
    action: "reviewer.link_used",
    targetType: "user",
    targetLabel: "Demo Admin",
  });
});
