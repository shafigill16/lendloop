import { expect, test } from "vitest";
import { api } from "./_generated/api";
import { initTest } from "./test.setup";
import { expectFail, makeAdmin, probe, signUp } from "./test.helpers";

test("store creates a user once and me returns it", async () => {
  const t = initTest();
  const { as, userId } = await signUp(t, {
    subject: "user_ada",
    name: "Ada Lovelace",
    email: "ada@example.com",
    givenName: "Ada",
  });

  expect(await as.mutation(api.users.store, {})).toBe(userId);
  expect(await t.run((ctx) => ctx.db.query("users").collect())).toHaveLength(1);

  const me = await as.query(api.users.me, {});
  expect(me?.firstName).toBe("Ada");
  expect(me).toEqual({
    _id: userId,
    firstName: "Ada",
    role: "user",
    trustedLender: false,
    hasEmail: true,
  });
});

test("store works without an email claim", async () => {
  const t = initTest();
  const { as, userId } = await signUp(t, {
    subject: "user_sam",
    name: "Sam Rivers",
  });

  const me = await as.query(api.users.me, {});
  expect(me?.hasEmail).toBe(false);
  expect(me?.firstName).toBe("Sam");
  expect((await t.run((ctx) => ctx.db.get(userId)))?.email).toBeUndefined();
});

test("me is null before store and when signed out", async () => {
  const t = initTest();
  expect(await t.query(api.users.me, {})).toBeNull();

  // Signed in with Clerk, but users.store has not run yet: the first load after sign-up.
  const as = t.withIdentity({ subject: "user_new", name: "New Person" });
  expect(await as.query(api.users.me, {})).toBeNull();

  await as.mutation(api.users.store, {});
  expect(await as.query(api.users.me, {})).not.toBeNull();
});

test("new users are plain users, not trusted", async () => {
  const t = initTest();
  const { userId } = await signUp(t, {
    subject: "user_ada",
    name: "Ada Lovelace",
  });

  const row = await t.run((ctx) => ctx.db.get(userId));
  expect(row?.role).toBe("user");
  expect(row?.trustedLender).toBe(false);
});

test("userQuery refuses a signed-in identity with no stored row", async () => {
  const t = initTest();
  const as = t.withIdentity({ subject: "user_ghost", name: "Ghost" });

  await expectFail(as.query(probe.userQuery, {}), "USER_NOT_STORED");
  // users.me is how pages notice this and wait, instead of showing an error.
  expect(await as.query(api.users.me, {})).toBeNull();
});

test("store needs a signed-in identity", async () => {
  const t = initTest();
  await expectFail(t.mutation(api.users.store, {}), "NOT_AUTHENTICATED");
});

test.each([
  {
    claims: { name: "Grace Hopper" },
    expected: { name: "Grace Hopper", firstName: "Grace" },
  },
  {
    claims: { name: "Grace Hopper", givenName: "Gracie" },
    expected: { name: "Grace Hopper", firstName: "Gracie" },
  },
  {
    claims: { email: "linus.t@example.com" },
    expected: { name: "linus.t", firstName: "linus.t" },
  },
  {
    claims: { name: "   ", email: "grace@example.com" },
    expected: { name: "grace", firstName: "grace" },
  },
  { claims: {}, expected: { name: "Neighbour", firstName: "Neighbour" } },
])("store names a user from $claims", async ({ claims, expected }) => {
  const t = initTest();
  const as = t.withIdentity({ subject: "user_x", ...claims });
  const userId = await as.mutation(api.users.store, {});

  const row = await t.run((ctx) => ctx.db.get(userId));
  expect(row).toMatchObject(expected);
});

test("store follows the token: an email it no longer carries is dropped", async () => {
  const t = initTest();
  const { userId } = await signUp(t, {
    subject: "user_ada",
    name: "Ada Lovelace",
    givenName: "Ada",
    email: "ada@example.com",
  });

  // The same person, signing in again with a token that has no email and no given name.
  const again = t.withIdentity({ subject: "user_ada", name: "Ada Lovelace" });
  expect(await again.mutation(api.users.store, {})).toBe(userId);

  const row = await t.run((ctx) => ctx.db.get(userId));
  expect(row?.email).toBeUndefined();
  expect(row?.firstName).toBe("Ada");
  expect((await again.query(api.users.me, {}))?.hasEmail).toBe(false);
});

test("store keeps the name and email current but never touches role or trust", async () => {
  const t = initTest();
  const { userId } = await signUp(t, {
    subject: "user_ada",
    name: "Ada Lovelace",
  });
  await makeAdmin(t, userId);
  await t.run(async (ctx) => {
    await ctx.db.patch(userId, { trustedLender: true });
  });

  // Next sign-in: a new name, and an email claim that was not mapped before.
  const again = t.withIdentity({
    subject: "user_ada",
    name: "Ada King",
    givenName: "Ada",
    email: "ada@example.com",
  });
  expect(await again.mutation(api.users.store, {})).toBe(userId);

  const row = await t.run((ctx) => ctx.db.get(userId));
  expect(row).toMatchObject({
    name: "Ada King",
    firstName: "Ada",
    email: "ada@example.com",
    role: "admin",
    trustedLender: true,
  });
  expect(await t.run((ctx) => ctx.db.query("users").collect())).toHaveLength(1);
});
