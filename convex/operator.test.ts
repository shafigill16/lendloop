import { expect, test } from "vitest";
import { internal } from "./_generated/api";
import { initTest } from "./test.setup";
import { expectFail, makeAdmin, signUp } from "./test.helpers";

test("grantAdmin sets role admin and writes the audit", async () => {
  const t = initTest();
  const { userId } = await signUp(t, {
    subject: "user_ada",
    name: "Ada Lovelace",
    email: "ada@example.com",
  });

  await t.mutation(internal.operator.grantAdmin, { email: "ada@example.com" });

  const row = await t.run((ctx) => ctx.db.get(userId));
  expect(row?.role).toBe("admin");

  const audit = await t.run((ctx) => ctx.db.query("auditLog").collect());
  expect(audit).toHaveLength(1);
  expect(audit[0]).toMatchObject({
    action: "user.admin_granted",
    targetType: "user",
    targetId: userId,
  });
  // An operator command has no signed-in actor.
  expect(audit[0].actorId).toBeUndefined();
});

test("grantAdmin fails NOT_FOUND for an unknown email", async () => {
  const t = initTest();
  await signUp(t, {
    subject: "user_ada",
    name: "Ada Lovelace",
    email: "ada@example.com",
  });

  const message = await expectFail(
    t.mutation(internal.operator.grantAdmin, { email: "nobody@example.com" }),
    "NOT_FOUND",
  );
  expect(message).toContain("nobody@example.com");
  expect(await t.run((ctx) => ctx.db.query("auditLog").collect())).toEqual([]);
});

test("grantAdmin refuses when two accounts share the email, and promotes neither", async () => {
  const t = initTest();
  const first = await signUp(t, {
    subject: "user_one",
    name: "Ada One",
    email: "ada@example.com",
  });
  const second = await signUp(t, {
    subject: "user_two",
    name: "Ada Two",
    email: "ada@example.com",
  });

  await expect(
    t.mutation(internal.operator.grantAdmin, { email: "ada@example.com" }),
  ).rejects.toThrow(/more than one/i);

  for (const userId of [first.userId, second.userId]) {
    expect((await t.run((ctx) => ctx.db.get(userId)))?.role).toBe("user");
  }
  expect(await t.run((ctx) => ctx.db.query("auditLog").collect())).toEqual([]);
});

// An address does not change who it belongs to with its capitals: the token may carry it in one
// case and the operator type it in another.
test.each(["ADA@EXAMPLE.COM", "Ada@Example.com", "  ada@example.com\n"])(
  "grantAdmin and revokeAdmin find the account whatever the case of the typed email: %j",
  async (typed) => {
    const t = initTest();
    const { userId } = await signUp(t, {
      subject: "user_ada",
      name: "Ada Lovelace",
      email: "Ada@Example.com",
    });

    await t.mutation(internal.operator.grantAdmin, { email: typed });
    expect((await t.run((ctx) => ctx.db.get(userId)))?.role).toBe("admin");

    await t.mutation(internal.operator.revokeAdmin, { email: typed });
    expect((await t.run((ctx) => ctx.db.get(userId)))?.role).toBe("user");

    const audit = await t.run((ctx) => ctx.db.query("auditLog").collect());
    expect(audit.map((row) => [row.action, row.targetId])).toEqual([
      ["user.admin_granted", userId],
      ["user.admin_revoked", userId],
    ]);
  },
);

test("grantAdmin still refuses two accounts whose emails differ only in case, and promotes neither", async () => {
  const t = initTest();
  const first = await signUp(t, {
    subject: "user_one",
    name: "Ada One",
    email: "ada@example.com",
  });
  const second = await signUp(t, {
    subject: "user_two",
    name: "Ada Two",
    email: "ADA@Example.COM",
  });

  await expect(
    t.mutation(internal.operator.grantAdmin, { email: "Ada@example.com" }),
  ).rejects.toThrow(/more than one/i);

  for (const userId of [first.userId, second.userId]) {
    expect((await t.run((ctx) => ctx.db.get(userId)))?.role).toBe("user");
  }
  expect(await t.run((ctx) => ctx.db.query("auditLog").collect())).toEqual([]);
});

test("the NOT_FOUND message gives the address as it was typed", async () => {
  const t = initTest();
  const message = await expectFail(
    t.mutation(internal.operator.grantAdmin, { email: " Nobody@Example.com " }),
    "NOT_FOUND",
  );
  expect(message).toContain("Nobody@Example.com");
});

test("revokeAdmin returns an admin to a plain user and writes the audit", async () => {
  const t = initTest();
  const { userId } = await signUp(t, {
    subject: "user_ada",
    name: "Ada Lovelace",
    email: "ada@example.com",
  });
  await makeAdmin(t, userId);

  await t.mutation(internal.operator.revokeAdmin, { email: "ada@example.com" });

  const row = await t.run((ctx) => ctx.db.get(userId));
  expect(row?.role).toBe("user");

  const audit = await t.run((ctx) => ctx.db.query("auditLog").collect());
  expect(audit).toHaveLength(1);
  expect(audit[0]).toMatchObject({
    action: "user.admin_revoked",
    targetType: "user",
    targetId: userId,
  });
  expect(audit[0].actorId).toBeUndefined();
});

test("revokeAdmin fails NOT_FOUND for an unknown email", async () => {
  const t = initTest();
  await expectFail(
    t.mutation(internal.operator.revokeAdmin, { email: "nobody@example.com" }),
    "NOT_FOUND",
  );
});
