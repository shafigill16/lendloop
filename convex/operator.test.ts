import { expect, test } from "vitest";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { notificationsPaused } from "./lib/notify";
import { initTest } from "./test.setup";
import { expectFail, makeAdmin, signUp, type Tester } from "./test.helpers";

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

// ---- pausing the notifications --------------------------------------------------------------

const settings = (t: Tester) =>
  t.run((ctx) => ctx.db.query("automationSettings").collect());
const auditRows = (t: Tester) => t.run((ctx) => ctx.db.query("auditLog").collect());

test("pauseNotifications holds every notification and writes one audit row", async () => {
  const t = initTest();
  expect(await t.run((ctx) => notificationsPaused(ctx))).toBe(false);

  await t.mutation(internal.operator.pauseNotifications, {});

  expect(await t.run((ctx) => notificationsPaused(ctx))).toBe(true);
  expect(await settings(t)).toMatchObject([{ notificationsPaused: true }]);
  const audit = await auditRows(t);
  expect(audit).toHaveLength(1);
  expect(audit[0]).toMatchObject({
    action: "automation.paused",
    targetType: "automation",
    targetId: "notifications",
  });
  // An operator command has no signed-in actor.
  expect(audit[0].actorId).toBeUndefined();
});

test("resumeNotifications lifts the hold and writes one audit row", async () => {
  const t = initTest();
  await t.mutation(internal.operator.pauseNotifications, {});

  await t.mutation(internal.operator.resumeNotifications, {});

  expect(await t.run((ctx) => notificationsPaused(ctx))).toBe(false);
  // The one settings row is changed back, not a second made.
  expect(await settings(t)).toMatchObject([{ notificationsPaused: false }]);
  const audit = await auditRows(t);
  expect(audit.map((row) => row.action)).toEqual([
    "automation.paused",
    "automation.resumed",
  ]);
  expect(audit[1]).toMatchObject({
    targetType: "automation",
    targetId: "notifications",
  });
  expect(audit[1].actorId).toBeUndefined();
});

test("resumeNotifications works when nothing was ever paused, and says so in the audit", async () => {
  const t = initTest();

  await t.mutation(internal.operator.resumeNotifications, {});

  expect(await t.run((ctx) => notificationsPaused(ctx))).toBe(false);
  expect(await settings(t)).toMatchObject([{ notificationsPaused: false }]);
  expect((await auditRows(t)).map((row) => row.action)).toEqual([
    "automation.resumed",
  ]);
});

test("pausing twice keeps one settings row, and each command is audited", async () => {
  const t = initTest();

  await t.mutation(internal.operator.pauseNotifications, {});
  await t.mutation(internal.operator.pauseNotifications, {});

  expect(await settings(t)).toMatchObject([{ notificationsPaused: true }]);
  expect(await auditRows(t)).toHaveLength(2);
});

// A held row goes back to waiting when the hold is lifted. With the automation switched off here,
// that is all that can happen: nothing is queued for sending.
test("resumeNotifications puts held rows back to pending, and leaves the others as they are", async () => {
  const t = initTest();
  const { userId } = await signUp(t, {
    subject: "user_ada",
    name: "Ada Lovelace",
    email: "ada@lendloop.test",
  });
  const row = (status: Doc<"outbox">["status"]) =>
    t.run((ctx) =>
      ctx.db.insert("outbox", {
        eventId: crypto.randomUUID(),
        type: "approved",
        recipientId: userId,
        status,
        attempts: 0,
      }),
    );
  const held = await row("paused");
  const delivered = await row("delivered");
  const failed = await row("failed");
  const skipped = await row("skipped");
  await t.mutation(internal.operator.pauseNotifications, {});

  await t.mutation(internal.operator.resumeNotifications, {});

  const status = async (id: Id<"outbox">) =>
    (await t.run((ctx) => ctx.db.get(id)))?.status;
  expect(await status(held)).toBe("pending");
  expect(await status(delivered)).toBe("delivered");
  expect(await status(failed)).toBe("failed");
  expect(await status(skipped)).toBe("skipped");
});
