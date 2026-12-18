import { expect, test } from "vitest";
import { api } from "./_generated/api";
import { initTest } from "./test.setup";
import { expectFail, makeAdmin, signUp, type Tester } from "./test.helpers";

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

test("every use is its own row", async () => {
  const t = initTest();
  const { as } = await demoAdmin(t);

  await as.mutation(api.reviewer.recordUse, {});
  await as.mutation(api.reviewer.recordUse, {});

  expect((await auditRows(t)).map((row) => row.action)).toEqual([
    "reviewer.link_used",
    "reviewer.link_used",
  ]);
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
