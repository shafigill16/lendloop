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
  // Signed HTTP endpoints for n8n; each verifies the signature before anything else.
  "httpAction",
];

// A name that reads like a builder: the raw ones, or anything ending in Query, Mutation or
// Action. One that is not approved needs a decision, so it is reported.
const looksLikeBuilder = (name: string) =>
  RAW_BUILDERS.includes(name) || /(Query|Mutation|Action)$/.test(name);

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
}

// What is wrong in one module's text, one line per problem. `moduleName` is the path under
// convex/ without its extension, the way a function is named in the api ("users", "lib/x").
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

// What Convex takes as a module: ENTRY_POINT_EXTENSIONS in node_modules/convex/src/bundler/
// index.ts. Compare it when Convex is upgraded.
const MODULE_EXTENSIONS = [
  ".js",
  ".mjs",
  ".cjs",
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".jsx",
];

// The wrappers are made out of the raw builders here, so this is the one deployed file that
// has to use them.
const WRAPPER_MODULE = "lib/functions.ts";

// Whether a file has to pass the scan. `path` is under convex/, written with "/". That is
// every file Convex deploys as a module, lib/ included: a module extension, a single dot in
// the name (which leaves out *.test.ts, *.fixtures.ts, *.config.ts and test.helpers.ts), and
// nothing from _generated/. The bundler also skips schema.ts and names with a space; they are
// read here anyway, which does no harm.
function isScanned(path: string): boolean {
  return (
    MODULE_EXTENSIONS.some((extension) => path.endsWith(extension)) &&
    !path.startsWith("_generated/") &&
    path.split("/").pop()!.split(".").length === 2 &&
    path !== WRAPPER_MODULE
  );
}

// The path without its extension, the way the api names a module ("users", "lib/limits").
function moduleNameOf(path: string): string {
  return path.replace(/\.[^./]+$/, "");
}

// Every problem in some files, given as path under convex/ -> text.
function scan(files: Record<string, string>): string[] {
  return Object.entries(files)
    .filter(([path]) => isScanned(path))
    .flatMap(([path, source]) => findViolations(moduleNameOf(path), source));
}

const convexDir = fileURLToPath(new URL(".", import.meta.url));

function readScannedFiles(): Record<string, string> {
  const paths = readdirSync(convexDir, { recursive: true, encoding: "utf8" })
    .map((path) => path.replaceAll("\\", "/"))
    .filter(isScanned);
  return Object.fromEntries(
    paths.map((path) => [path, readFileSync(`${convexDir}${path}`, "utf8")]),
  );
}

test("every public Convex function uses a wrapper or an internal builder", () => {
  expect(scan(readScannedFiles())).toEqual([]);
});

test("the scan reads the deployed modules, lib/ included, so passing means something", () => {
  const modules = Object.keys(readScannedFiles()).map(moduleNameOf);
  expect(modules).toEqual(
    expect.arrayContaining(["users", "operator", "lib/audit", "lib/limits"]),
  );
  expect(modules).not.toContain("lib/functions");
});

test.each([
  "users.ts",
  "lib/foo.ts",
  "lib/nested/deep.ts",
  "mail.tsx",
  "mail.js",
  "mail.mjs",
  "mail.cjs",
  "mail.mts",
  "mail.cts",
  "mail.jsx",
  // Only lib/functions.ts is exempt, not the file name.
  "functions.ts",
  "lib/nested/functions.ts",
])("the scan reads %s, which Convex deploys", (path) => {
  expect(isScanned(path)).toBe(true);
});

test.each([
  { what: "generated code", path: "_generated/api.js" },
  { what: "generated typings", path: "_generated/server.d.ts" },
  { what: "a test", path: "users.test.ts" },
  { what: "a test in lib/", path: "lib/limits.test.ts" },
  { what: "a fixtures file", path: "lib/functions.fixtures.ts" },
  { what: "a config file", path: "convex.config.ts" },
  { what: "the test helpers", path: "test.helpers.ts" },
  { what: "the wrapper module", path: "lib/functions.ts" },
  { what: "a file Convex does not take as a module", path: "notes.md" },
  { what: "a folder", path: "lib" },
])("the scan leaves out $what ($path)", ({ path }) => {
  expect(isScanned(path)).toBe(false);
});

const RAW_QUERY =
  "export const leak = query({ args: {}, handler: async () => 1 });";

test("the scan flags a raw builder in lib/, not only in the top-level modules", () => {
  expect(scan({ "lib/foo.ts": RAW_QUERY })).toEqual([
    expect.stringContaining("lib/foo.leak is built with raw query()"),
  ]);
});

test("the scan flags a raw builder in a .tsx or .js module", () => {
  expect(scan({ "mail.tsx": RAW_QUERY, "sms.js": RAW_QUERY })).toEqual([
    expect.stringContaining("mail.leak is built with raw query()"),
    expect.stringContaining("sms.leak is built with raw query()"),
  ]);
});

test("the scan skips generated code, tests, fixtures and the wrapper module", () => {
  const wrappers =
    "export const userQuery = customQuery(query, customCtx(async () => ({})));";
  expect(
    scan({
      "_generated/server.js": RAW_QUERY,
      "users.test.ts": RAW_QUERY,
      "lib/functions.fixtures.ts": RAW_QUERY,
      "lib/functions.ts": wrappers,
    }),
  ).toEqual([]);
  // The exemption is that one file, not the name: a copy anywhere else is scanned.
  expect(
    scan({ "functions.ts": wrappers, "lib/nested/functions.ts": wrappers }),
  ).toHaveLength(2);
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

test("the scan accepts the wrappers, the internal builders and HTTP actions", () => {
  const source = `
    export const a = userQuery({ args: {}, handler: async () => 1 });
    export const b = userMutation({ args: {}, handler: async () => 1 });
    export const c = adminQuery({ args: {}, handler: async () => 1 });
    export const d = adminMutation({ args: {}, handler: async () => 1 });
    export const e = internalQuery({ args: {}, handler: async () => 1 });
    export const f = internalMutation({ args: {}, handler: async () => 1 });
    export const g = internalAction({ args: {}, handler: async () => 1 });
    export const h = httpAction(async () => new Response());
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

// The routes n8n calls back on are open to the internet. Each one is made with `signed` in http.ts,
// which checks the signature before the route runs. A route built with an httpAction() of its own would
// skip that check, so the file may hold one httpAction() call, and it has to be inside `signed`.
function findHttpProblems(source: string): string[] {
  const code = stripComments(source);
  const calls = [...code.matchAll(/\bhttpAction(?:Generic)?\s*\(/g)].map(
    (call) => call.index,
  );
  const problems: string[] = [];
  if (calls.length !== 1) {
    problems.push(`expected exactly one httpAction( call, found ${calls.length}`);
  }

  const start = code.indexOf("function signed(");
  if (start < 0) return [...problems, "there is no function signed("];
  // The function runs to the first line after it that is only a closing brace, indented as the line
  // it starts on is.
  const indent = code.slice(code.lastIndexOf("\n", start) + 1).match(/^[ \t]*/)![0];
  const end = code.indexOf(`\n${indent}}`, start);
  if (end < 0) return [...problems, "the end of function signed( could not be found"];
  if (calls.some((at) => at < start || at > end)) {
    problems.push("an httpAction( call is outside function signed(");
  }
  return problems;
}

test("http.ts builds every route with the one httpAction() that is in `signed`, which checks the signature", () => {
  expect(
    findHttpProblems(readFileSync(`${convexDir}http.ts`, "utf8")),
  ).toEqual([]);
});

const SIGNED = `
  function signed(handle) {
    return httpAction(async (ctx, request) => handle(ctx));
  }
`;
const ROUTE = (builder: string) => `
  http.route({
    path: "/open",
    method: "GET",
    handler: ${builder}(async () => reply(200, {})),
  });
`;

test("the check on http.ts accepts a file with its one httpAction() inside signed", () => {
  expect(findHttpProblems(SIGNED + ROUTE("signed"))).toEqual([]);
});

test.each([
  {
    what: "a route made with an httpAction() of its own",
    source: SIGNED + ROUTE("httpAction"),
    problem: "expected exactly one httpAction( call, found 2",
  },
  {
    what: "a route made with the generic httpAction",
    source: SIGNED + ROUTE("httpActionGeneric"),
    problem: "expected exactly one httpAction( call, found 2",
  },
  {
    what: "the only httpAction() outside signed",
    source: `
      function signed(handle) {
        return handle;
      }
    ${ROUTE("httpAction")}`,
    problem: "an httpAction( call is outside function signed(",
  },
  {
    what: "no httpAction() at all",
    source: `
      function signed(handle) {
        return handle;
      }
    `,
    problem: "expected exactly one httpAction( call, found 0",
  },
  {
    what: "no function signed(",
    source: ROUTE("httpAction"),
    problem: "there is no function signed(",
  },
  {
    what: "a function signed( whose end cannot be found",
    source: "function signed(handle) { return httpAction(handle); }",
    problem: "the end of function signed( could not be found",
  },
])("the check on http.ts flags $what", ({ source, problem }) => {
  expect(findHttpProblems(source)).toContain(problem);
});

test("the check on http.ts ignores an httpAction( that is only in a comment", () => {
  const source = `
    // A route with its own httpAction( would skip the signature check.
    /* httpAction( */
    function signed(handle) {
      return httpAction(async (ctx, request) => handle(ctx));
    }
  `;
  expect(findHttpProblems(source)).toEqual([]);
});
