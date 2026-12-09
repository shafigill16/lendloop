import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

// Every public Convex function must be built with a wrapper from lib/functions.ts, so a
// forgotten permission check fails here instead of reaching production. The only public
// functions allowed to use the raw `query` / `mutation` / `action` are named below, as
// "module.export". Everything else uses the wrappers or an internal builder.
const RAW_PUBLIC_ALLOWLIST = ["users.store", "users.me", "tools.listPublic"];

// Open to every caller, with no sign-in check.
const RAW_BUILDERS = ["query", "mutation", "action"];

const APPROVED_BUILDERS = [
  // Check the signed-in user, and the admin role for the admin ones.
  "userQuery",
  "userMutation",
  "adminQuery",
  "adminMutation",
  // Callable only from other Convex functions and the operator's command line.
  "internalQuery",
  "internalMutation",
  "internalAction",
];

// A name that reads like a builder: the raw ones, or anything ending in Query, Mutation or
// Action. One that is not approved needs a decision, so it is reported.
const looksLikeBuilder = (name: string) =>
  RAW_BUILDERS.includes(name) || /(Query|Mutation|Action)$/.test(name);

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
}

// What is wrong in one module's text, one line per problem. `moduleName` is the path under
// convex/ without ".ts", the way a function is named in the api ("users", "lib/x").
function findViolations(moduleName: string, source: string): string[] {
  const code = stripComments(source);
  const problems: string[] = [];

  const exported =
    /^\s*export\s+const\s+([A-Za-z_$][\w$]*)\s*=\s*([A-Za-z_$][\w$]*)\s*\(/gm;
  for (const [, exportName, builder] of code.matchAll(exported)) {
    const fn = `${moduleName}.${exportName}`;
    if (RAW_BUILDERS.includes(builder)) {
      if (!RAW_PUBLIC_ALLOWLIST.includes(fn)) {
        problems.push(
          `${fn} is built with raw ${builder}(): use userQuery, userMutation, adminQuery, adminMutation or an internal builder`,
        );
      }
    } else if (looksLikeBuilder(builder) && !APPROVED_BUILDERS.includes(builder)) {
      problems.push(`${fn} is built with ${builder}(), which is not an approved builder`);
    }
  }

  // A default export is a function too, and has no place on the allowlist.
  const defaults = /^\s*export\s+default\s+(query|mutation|action)\s*\(/gm;
  for (const [, builder] of code.matchAll(defaults)) {
    problems.push(`${moduleName}.default is built with raw ${builder}()`);
  }

  return problems;
}

const convexDir = fileURLToPath(new URL(".", import.meta.url));

// The modules that become Convex functions. Like `convex dev`, this takes .ts files with a
// single dot in the name, which leaves out *.test.ts, *.config.ts and test.helpers.ts. The
// lib/ folder holds the builders themselves, and _generated/ is written by Convex.
function functionModules(): string[] {
  return readdirSync(convexDir, { recursive: true, encoding: "utf8" })
    .map((path) => path.replaceAll("\\", "/"))
    .filter((path) => !path.startsWith("lib/") && !path.startsWith("_generated/"))
    .filter((path) => path.endsWith(".ts"))
    .filter((path) => path.split("/").pop()!.split(".").length === 2)
    .map((path) => path.slice(0, -".ts".length));
}

test("every public Convex function uses a wrapper or an internal builder", () => {
  const problems = functionModules().flatMap((moduleName) =>
    findViolations(
      moduleName,
      readFileSync(`${convexDir}${moduleName}.ts`, "utf8"),
    ),
  );
  expect(problems).toEqual([]);
});

test("the scan reads the function modules, so passing means something", () => {
  expect(functionModules()).toEqual(
    expect.arrayContaining(["users", "operator"]),
  );
});

test("the scan flags a raw builder that is not on the allowlist", () => {
  const source = `
    export const peek = query({ args: {}, handler: async () => 1 });
    export const poke = mutation({ args: {}, handler: async () => 1 });
    export const fire = action({ args: {}, handler: async () => 1 });
  `;
  expect(findViolations("tools", source)).toEqual([
    expect.stringContaining("tools.peek is built with raw query()"),
    expect.stringContaining("tools.poke is built with raw mutation()"),
    expect.stringContaining("tools.fire is built with raw action()"),
  ]);
});

test("the scan lets the allowlisted functions use a raw builder, only in their own module", () => {
  const source = `export const store = mutation({ args: {}, handler: async () => 1 });`;
  expect(findViolations("users", source)).toEqual([]);
  expect(findViolations("tools", source)).toHaveLength(1);
});

test("the scan accepts the wrappers and the internal builders", () => {
  const source = `
    export const a = userQuery({ args: {}, handler: async () => 1 });
    export const b = userMutation({ args: {}, handler: async () => 1 });
    export const c = adminQuery({ args: {}, handler: async () => 1 });
    export const d = adminMutation({ args: {}, handler: async () => 1 });
    export const e = internalQuery({ args: {}, handler: async () => 1 });
    export const f = internalMutation({ args: {}, handler: async () => 1 });
    export const g = internalAction({ args: {}, handler: async () => 1 });
  `;
  expect(findViolations("loans", source)).toEqual([]);
});

test("the scan flags a builder it has not been told about", () => {
  const source = `export const sneaky = customQuery(query, NoOp)({ args: {}, handler: async () => 1 });`;
  expect(findViolations("loans", source)).toEqual([
    expect.stringContaining("loans.sneaky is built with customQuery()"),
  ]);
});

test("the scan flags a raw default export, and splits the declaration over lines", () => {
  expect(
    findViolations("loans", `export default query({ args: {}, handler: async () => 1 });`),
  ).toEqual([expect.stringContaining("loans.default")]);
  expect(
    findViolations("loans", `export const spread =\n  mutation(\n    { args: {}, handler: async () => 1 },\n  );`),
  ).toEqual([expect.stringContaining("loans.spread")]);
});

test("the scan ignores comments and exports that are not functions", () => {
  const source = `
    // export const old = query({ args: {}, handler: async () => 1 });
    /* export const older = mutation({ args: {}, handler: async () => 1 }); */
    export const DAY_MS = 86_400_000;
    export const shape = v.object({ id: v.string() });
    export const ttl = computeTtl(60);
    export function helper() {}
  `;
  expect(findViolations("loans", source)).toEqual([]);
});
