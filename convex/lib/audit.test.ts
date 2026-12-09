import { expect, test } from "vitest";
import { initTest } from "../test.setup";
import { signUp } from "../test.helpers";
import { writeAudit } from "./audit";

test("writeAudit records the actor, the action, the target and the reason", async () => {
  const t = initTest();
  const { userId: adminId } = await signUp(t, {
    subject: "user_admin",
    name: "Ada Lovelace",
  });

  await t.run((ctx) =>
    writeAudit(ctx, {
      actorId: adminId,
      action: "tool.removed",
      targetType: "tool",
      targetId: "some-tool-id",
      reason: "Not a tool",
    }),
  );

  const rows = await t.run((ctx) => ctx.db.query("auditLog").collect());
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    actorId: adminId,
    action: "tool.removed",
    targetType: "tool",
    targetId: "some-tool-id",
    reason: "Not a tool",
  });
});

test("writeAudit takes an automation action on an automation target", async () => {
  const t = initTest();
  const { userId: adminId } = await signUp(t, {
    subject: "user_admin",
    name: "Ada Lovelace",
  });

  await t.run((ctx) =>
    writeAudit(ctx, {
      actorId: adminId,
      action: "automation.paused",
      targetType: "automation",
      targetId: "notifications",
    }),
  );

  const rows = await t.run((ctx) => ctx.db.query("auditLog").collect());
  expect(rows).toMatchObject([
    {
      actorId: adminId,
      action: "automation.paused",
      targetType: "automation",
      targetId: "notifications",
    },
  ]);
});

test("writeAudit leaves the actor and reason out when there are none", async () => {
  const t = initTest();

  await t.run((ctx) =>
    writeAudit(ctx, {
      action: "user.trusted",
      targetType: "user",
      targetId: "some-user-id",
    }),
  );

  const rows = await t.run((ctx) => ctx.db.query("auditLog").collect());
  expect(rows).toHaveLength(1);
  expect(rows[0].actorId).toBeUndefined();
  expect(rows[0].reason).toBeUndefined();
});
