import type { TestConvexForDataModel } from "convex-test";
import { makeFunctionReference } from "convex/server";
import { ConvexError } from "convex/values";
import { expect } from "vitest";
import { api } from "./_generated/api";
import type { DataModel, Id } from "./_generated/dataModel";
import type { ErrorCode } from "./lib/errors";

// The root test instance and one made with `withIdentity` both fit this.
export type Tester = TestConvexForDataModel<DataModel>;

// Signs a person in and stores their user row, the way the app does on first load.
export async function signUp(
  t: Tester,
  who: { subject: string; name: string; email?: string; givenName?: string },
): Promise<{ as: Tester; userId: Id<"users"> }> {
  const as = t.withIdentity(who);
  const userId = await as.mutation(api.users.store, {});
  return { as, userId };
}

// There is no public way to become an admin, so tests patch the role directly.
export async function makeAdmin(t: Tester, userId: Id<"users">): Promise<void> {
  await t.run(async (ctx) => {
    await ctx.db.patch(userId, { role: "admin" });
  });
}

// Waits for a call that must be refused. Checks the error code, not the wording, and
// hands back the message for the tests that care what the person is told.
export async function expectFail(
  call: Promise<unknown>,
  code: ErrorCode,
): Promise<string> {
  let refused = false;
  let thrown: unknown;
  try {
    await call;
  } catch (error) {
    refused = true;
    thrown = error;
  }
  expect(refused, `expected a ${code} refusal, but the call went through`).toBe(
    true,
  );
  expect(thrown, `expected a ${code} refusal, but got another error`)
    .toBeInstanceOf(ConvexError);
  const { code: actual, message } = (
    thrown as ConvexError<{ code: string; message: string }>
  ).data;
  expect(actual).toBe(code);
  return message;
}

// One function per wrapper, defined in lib/functions.fixtures.ts. They are not in the generated
// `api` (that file is never deployed), so they are referenced by name. Each returns the id of
// the user the wrapper found.
const probeRef = <Type extends "query" | "mutation">(name: string) =>
  makeFunctionReference<Type, Record<string, never>, Id<"users">>(
    `lib/functions.fixtures:${name}`,
  );

export const probe = {
  userQuery: probeRef<"query">("probeUserQuery"),
  userMutation: probeRef<"mutation">("probeUserMutation"),
  adminQuery: probeRef<"query">("probeAdminQuery"),
  adminMutation: probeRef<"mutation">("probeAdminMutation"),
};
