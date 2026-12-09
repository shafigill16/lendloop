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
  // The whole name is for admins and may fall back to the start of the email. The first name is
  // what other members see, and it is never taken from the email.
  {
    claims: { email: "linus.t@example.com" },
    expected: { name: "linus.t", firstName: "Neighbour" },
  },
  {
    claims: { name: "   ", email: "grace@example.com" },
    expected: { name: "grace", firstName: "Neighbour" },
  },
  {
    claims: { email: "linus.t@example.com", givenName: "Linus" },
    expected: { name: "linus.t", firstName: "Linus" },
  },
  {
    claims: { givenName: "  ", name: "Grace Hopper", email: "grace@example.com" },
    expected: { name: "Grace Hopper", firstName: "Grace" },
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

test("a member whose token has no name shows to others as Neighbour, never as the start of their email", async () => {
  const t = initTest();
  // Signed in with an email and nothing else: no name, no given name.
  const quiet = t.withIdentity({
    subject: "user_quiet",
    email: "jane.doe@example.com",
  });
  const quietId = await quiet.mutation(api.users.store, {});
  const bob = await signUp(t, {
    subject: "user_bob",
    name: "Bob Stone",
    givenName: "Bob",
  });
  // The whole name is for admins; only the first name is shown to other members.
  expect(await t.run((ctx) => ctx.db.get(quietId))).toMatchObject({
    name: "jane.doe",
    firstName: "Neighbour",
  });

  const drill = {
    name: "Cordless drill",
    category: "power-tools",
    condition: "good",
    description: "",
  } as const;
  const quietsTool = await t.run((ctx) =>
    ctx.db.insert("tools", { ownerId: quietId, ...drill }),
  );
  const bobsTool = await t.run((ctx) =>
    ctx.db.insert("tools", { ownerId: bob.userId, ...drill, name: "Ladder" }),
  );
  const bobAsks = await t.run((ctx) =>
    ctx.db.insert("loans", {
      toolId: quietsTool,
      ownerId: quietId,
      borrowerId: bob.userId,
      startDate: "2026-12-11",
      endDate: "2026-12-12",
      status: "requested",
    }),
  );
  await t.run((ctx) =>
    ctx.db.insert("loans", {
      toolId: bobsTool,
      ownerId: bob.userId,
      borrowerId: quietId,
      startDate: "2026-12-14",
      endDate: "2026-12-15",
      status: "requested",
    }),
  );

  const tools = await bob.as.query(api.tools.list, {});
  const asked = await bob.as.query(api.loans.myRequests, {});
  const one = await bob.as.query(api.loans.get, { loanId: bobAsks });
  const incoming = await bob.as.query(api.loans.incoming, {});

  expect(tools.map((tool) => [tool.name, tool.ownerFirstName])).toEqual([
    ["Ladder", "Bob"],
    ["Cordless drill", "Neighbour"],
  ]);
  expect(asked.map((loan) => loan.ownerFirstName)).toEqual(["Neighbour"]);
  expect(one?.ownerFirstName).toBe("Neighbour");
  expect(incoming.map((loan) => loan.borrowerFirstName)).toEqual(["Neighbour"]);
  // Nothing Bob is sent carries the start of the email.
  const seen = JSON.stringify([tools, asked, one, incoming]);
  expect(seen).not.toMatch(/jane|doe|@/i);
});

test("signing in again replaces a first name that an earlier version took from the email", async () => {
  const t = initTest();
  const as = t.withIdentity({ subject: "user_grace", email: "grace@example.com" });
  const userId = await as.mutation(api.users.store, {});
  // The row as it was written before first names stopped coming from the email.
  await t.run((ctx) => ctx.db.patch(userId, { firstName: "grace" }));

  expect(await as.mutation(api.users.store, {})).toBe(userId);

  const row = await t.run((ctx) => ctx.db.get(userId));
  expect(row).toMatchObject({ name: "grace", firstName: "Neighbour" });
  expect((await as.query(api.users.me, {}))?.firstName).toBe("Neighbour");
});

// What the operator types to find someone is compared without regard to case, so the address is
// kept in lower case. The name that falls back to the start of it is not: that is only for show.
test("store keeps the email in lower case, and a name taken from it as it was written", async () => {
  const t = initTest();
  const as = t.withIdentity({
    subject: "user_jane",
    email: "Jane.Doe@Example.COM",
  });

  const userId = await as.mutation(api.users.store, {});

  expect(await t.run((ctx) => ctx.db.get(userId))).toMatchObject({
    email: "jane.doe@example.com",
    name: "Jane.Doe",
    firstName: "Neighbour",
  });
  expect((await as.query(api.users.me, {}))?.hasEmail).toBe(true);
});

test("signing in again with the same address in other capitals is no change, and one account", async () => {
  const t = initTest();
  const first = t.withIdentity({ subject: "user_jane", email: "jane@example.com" });
  const userId = await first.mutation(api.users.store, {});

  const again = t.withIdentity({ subject: "user_jane", email: "Jane@Example.com" });
  expect(await again.mutation(api.users.store, {})).toBe(userId);

  expect(await t.run((ctx) => ctx.db.query("users").collect())).toHaveLength(1);
  expect((await t.run((ctx) => ctx.db.get(userId)))?.email).toBe("jane@example.com");
});

test("signing in again lower-cases an address that an earlier version kept as it came", async () => {
  const t = initTest();
  const as = t.withIdentity({ subject: "user_jane", email: "Jane@Example.com" });
  const userId = await as.mutation(api.users.store, {});
  await t.run((ctx) => ctx.db.patch(userId, { email: "Jane@Example.com" }));

  await as.mutation(api.users.store, {});

  expect((await t.run((ctx) => ctx.db.get(userId)))?.email).toBe("jane@example.com");
});
