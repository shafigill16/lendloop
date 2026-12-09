import { expect, test } from "vitest";
import { initTest } from "../test.setup";
import {
  expectFail,
  makeAdmin,
  probe,
  signUp,
  type Tester,
} from "../test.helpers";

// Each wrapper, called the way the app calls a function built with it.
const wrappers: Record<string, (t: Tester) => Promise<unknown>> = {
  userQuery: (t) => t.query(probe.userQuery, {}),
  userMutation: (t) => t.mutation(probe.userMutation, {}),
  adminQuery: (t) => t.query(probe.adminQuery, {}),
  adminMutation: (t) => t.mutation(probe.adminMutation, {}),
};
const names = Object.keys(wrappers);

test.each(names)("%s refuses a caller who is signed out", async (name) => {
  const t = initTest();
  await expectFail(wrappers[name](t), "NOT_AUTHENTICATED");
});

test.each(names)(
  "%s refuses a signed-in identity with no stored row",
  async (name) => {
    const t = initTest();
    const as = t.withIdentity({ subject: "user_ghost", name: "Ghost" });
    // Admin wrappers say the same thing: there is no row to check a role on.
    await expectFail(wrappers[name](as), "USER_NOT_STORED");
  },
);

test.each(["userQuery", "userMutation"])(
  "%s lets a stored user in and gives the handler their row",
  async (name) => {
    const t = initTest();
    const { as, userId } = await signUp(t, {
      subject: "user_ada",
      name: "Ada Lovelace",
    });
    expect(await wrappers[name](as)).toBe(userId);
  },
);

test.each(["adminQuery", "adminMutation"])(
  "%s refuses a plain user with FORBIDDEN, then lets them in once they are an admin",
  async (name) => {
    const t = initTest();
    const { as, userId } = await signUp(t, {
      subject: "user_ada",
      name: "Ada Lovelace",
    });
    await expectFail(wrappers[name](as), "FORBIDDEN");

    // The role is read on every call, so a change takes effect without signing in again.
    await makeAdmin(t, userId);
    expect(await wrappers[name](as)).toBe(userId);
  },
);

test("the admin wrappers also let an admin use the user wrappers", async () => {
  const t = initTest();
  const { as, userId } = await signUp(t, {
    subject: "user_ada",
    name: "Ada Lovelace",
  });
  await makeAdmin(t, userId);

  expect(await wrappers.userQuery(as)).toBe(userId);
  expect(await wrappers.userMutation(as)).toBe(userId);
});
