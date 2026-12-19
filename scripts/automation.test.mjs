import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  CREDENTIAL_IDS,
  INIT_NEXT_STEPS,
  LIVE_PARAMETER_PATH,
  SECRET_KEYS,
  WORKFLOW_TOKENS,
  awsParameterStore,
  convexSettings,
  convexVariableSetter,
  credentialRecords,
  initEnv,
  liveSecretsCommand,
  newSecret,
  parseEnv,
  parseLiveSecretsArgs,
  redact,
  removeSecretFolder,
  renderEnv,
  renderWorkflow,
  rotate,
  rotateSigningSecrets,
  rotationSteps,
  runLiveSecrets,
  runN8n,
  runProgram,
  withFileInContainer,
  withSecretFile,
  workflowSettings,
} from "./automation.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SCRIPT = path.join(ROOT, "scripts", "automation.mjs");
const COMPOSE_FILE = path.join(ROOT, "n8n", "docker-compose.yml");
const ENV_EXAMPLE = path.join(ROOT, "n8n", ".env.example");

// Made-up values, low in entropy on purpose: 64 lowercase hex digits each, so they pass for secrets
// in the code under test, but no secret scanner takes them for real ones.
const hex = (pair) => pair.repeat(32);
const SIGN_IN = hex("ab");
const SIGN_OUT = hex("cd");
const OTHER = hex("ef");

function fakeEnv(overrides = {}) {
  return {
    POSTGRES_PASSWORD: hex("11"),
    N8N_ENCRYPTION_KEY: hex("22"),
    N8N_RUNNERS_AUTH_TOKEN: hex("33"),
    LENDLOOP_TO_N8N_SECRET: SIGN_IN,
    N8N_TO_LENDLOOP_SECRET: SIGN_OUT,
    LENDLOOP_API_URL: "http://host.docker.internal:3211",
    EMAIL_FROM: "LendLoop <hello@lendloop.test>",
    OPERATOR_EMAIL: "operator@lendloop.test",
    N8N_WEBHOOK_BASE_URL: "http://localhost:5678/webhook",
    APP_URL: "http://localhost:3000",
    ...overrides,
  };
}

describe("newSecret", () => {
  test("is 64 lowercase hex digits, the shape Convex accepts", () => {
    expect(newSecret()).toMatch(/^[0-9a-f]{64}$/);
  });

  test("is new each time", () => {
    expect(newSecret()).not.toBe(newSecret());
  });
});

describe("parseEnv", () => {
  test("reads KEY=VALUE lines and skips comments and blank lines", () => {
    const text = ["# a comment", "", "A=1", "  # indented comment", "B=two words", "C="].join("\n");
    expect(parseEnv(text)).toEqual({ A: "1", B: "two words", C: "" });
  });

  test("takes everything after the first =, trims, and ignores a carriage return", () => {
    expect(parseEnv("A= x=y \r\nB=z\r\n")).toEqual({ A: "x=y", B: "z" });
  });

  test("drops matching quotes and a trailing comment, as Docker Compose does", () => {
    const text = ['A="quoted value"', "B='single'", "C=plain # not part of it", 'D="keeps # inside"'].join(
      "\n",
    );
    expect(parseEnv(text)).toEqual({
      A: "quoted value",
      B: "single",
      C: "plain",
      D: "keeps # inside",
    });
  });
});

describe("renderEnv", () => {
  const template = [
    "# Setup for n8n.",
    "",
    "# The database password.",
    "POSTGRES_PASSWORD=",
    "# Where the app lives.",
    "APP_URL=http://localhost:3000",
    "# The key.",
    "N8N_ENCRYPTION_KEY=",
    "",
  ].join("\n");

  test("fills in the values and keeps every comment, blank line and the order", () => {
    const out = renderEnv(template, { POSTGRES_PASSWORD: "one", N8N_ENCRYPTION_KEY: "two" });
    expect(out).toBe(
      [
        "# Setup for n8n.",
        "",
        "# The database password.",
        "POSTGRES_PASSWORD=one",
        "# Where the app lives.",
        "APP_URL=http://localhost:3000",
        "# The key.",
        "N8N_ENCRYPTION_KEY=two",
        "",
      ].join("\n"),
    );
  });

  test("replaces a value that is already there, and leaves the other lines alone", () => {
    const out = renderEnv(template, { APP_URL: "http://localhost:4000" });
    expect(out).toContain("APP_URL=http://localhost:4000");
    expect(out).toContain("POSTGRES_PASSWORD=\n");
    expect(out.split("\n")).toHaveLength(template.split("\n").length);
  });

  test("writes a value as it is, even one that looks like a replacement pattern", () => {
    expect(renderEnv(template, { POSTGRES_PASSWORD: "a$&b$1c" })).toContain("POSTGRES_PASSWORD=a$&b$1c");
  });

  test("keeps Windows line endings", () => {
    const out = renderEnv("A=\r\nB=keep\r\n", { A: "x" });
    expect(out).toBe("A=x\r\nB=keep\r\n");
  });

  test("refuses a name that is not in the template, without saying any value", () => {
    expect(() => renderEnv(template, { NOT_THERE: "secret-value-123" })).toThrow(/NOT_THERE/);
    expect(() => renderEnv(template, { NOT_THERE: "secret-value-123" })).not.toThrow(/secret-value-123/);
  });

  test("refuses a value that would run on to another line", () => {
    expect(() => renderEnv(template, { POSTGRES_PASSWORD: "a\nB=c" })).toThrow(/POSTGRES_PASSWORD/);
  });
});

describe("renderWorkflow", () => {
  const config = {
    LENDLOOP_API_URL: "http://host.docker.internal:3211",
    EMAIL_FROM: "LendLoop <hello@lendloop.test>",
    OPERATOR_EMAIL: "operator@lendloop.test",
  };
  const workflow = (text) => `{"url":"${text}"}`;

  test("replaces all three placeholders, wherever they are", () => {
    const json = JSON.stringify({
      a: "__LENDLOOP_API_URL__/automation/overdue",
      b: ["__EMAIL_FROM__", "__OPERATOR_EMAIL__"],
      c: { d: "from __EMAIL_FROM__ to __EMAIL_FROM__" },
    });
    const out = JSON.parse(renderWorkflow(json, config));
    expect(out).toEqual({
      a: "http://host.docker.internal:3211/automation/overdue",
      b: ["LendLoop <hello@lendloop.test>", "operator@lendloop.test"],
      c: { d: "from LendLoop <hello@lendloop.test> to LendLoop <hello@lendloop.test>" },
    });
  });

  test("escapes a value for a JSON string, so a quote or a backslash cannot break the file", () => {
    const tricky = { ...config, EMAIL_FROM: 'Lend"Loop \\ <hello@lendloop.test>' };
    const out = renderWorkflow(workflow("__EMAIL_FROM__"), tricky);
    expect(JSON.parse(out).url).toBe('Lend"Loop \\ <hello@lendloop.test>');
  });

  test("escapes a line break too", () => {
    const out = renderWorkflow(workflow("__EMAIL_FROM__"), { ...config, EMAIL_FROM: "a\nb" });
    expect(JSON.parse(out).url).toBe("a\nb");
  });

  test("inserts a value as it is, even one that looks like a replacement pattern", () => {
    const out = renderWorkflow(workflow("__EMAIL_FROM__"), { ...config, EMAIL_FROM: "a$&b$1c" });
    expect(JSON.parse(out).url).toBe("a$&b$1c");
  });

  test("throws on a placeholder it does not know", () => {
    expect(() => renderWorkflow(workflow("__SOMETHING_ELSE__"), config)).toThrow(/unknown.*__SOMETHING_ELSE__/);
  });

  test("throws when a value brings a placeholder back, so one is left over", () => {
    const leftover = { ...config, EMAIL_FROM: "__OPERATOR_EMAIL__" };
    expect(() => renderWorkflow(workflow("__EMAIL_FROM__"), leftover)).toThrow(/left over.*__OPERATOR_EMAIL__/);
  });

  test.each([
    ["an empty string", ""],
    ["only spaces", "   "],
    ["nothing at all", undefined],
  ])("throws on a value that is %s", (_, value) => {
    expect(() => renderWorkflow(workflow("__OPERATOR_EMAIL__"), { ...config, OPERATOR_EMAIL: value })).toThrow(
      /empty value.*__OPERATOR_EMAIL__/,
    );
  });

  test("does not mind a value it has no placeholder for", () => {
    expect(renderWorkflow(workflow("plain"), { ...config, OPERATOR_EMAIL: "" })).toBe(workflow("plain"));
  });
});

describe("redact", () => {
  test("replaces every secret with ***, wherever it appears", () => {
    const text = `failed with ${SIGN_IN} and again ${SIGN_IN}, then ${SIGN_OUT}`;
    expect(redact(text, [SIGN_IN, SIGN_OUT])).toBe("failed with *** and again ***, then ***");
  });

  test("leaves the text alone when there is nothing to hide", () => {
    expect(redact("all fine", [OTHER])).toBe("all fine");
  });

  test("ignores an empty secret, which would otherwise match between every letter", () => {
    expect(redact("all fine", ["", undefined])).toBe("all fine");
  });

  test("hides a longer secret whole when it contains a shorter one, whichever is listed first", () => {
    const short = "abcdefgh";
    const long = "abcdefghijklmnop";
    expect(redact(`token ${long} end`, [short, long])).toBe("token *** end");
    expect(redact(`token ${long} end`, [long, short])).toBe("token *** end");
  });
});

describe("runProgram", () => {
  // Runs a small piece of JavaScript as the program, with `extra` as its arguments.
  const node = (script, extra = [], options = {}) =>
    runProgram(process.execPath, ["-e", script, ...extra], options);

  test("returns what the program printed", () => {
    expect(node("process.stdout.write('hello')")).toBe("hello");
  });

  test("passes input on stdin", () => {
    expect(node("process.stdin.pipe(process.stdout)", [], { input: "from stdin" })).toBe("from stdin");
  });

  test("fails with the exit code and what the program said on stderr, secrets hidden", () => {
    const script = "console.error('could not log in with ' + process.argv[1]); process.exit(3)";
    let error;
    try {
      node(script, [SIGN_IN], { secrets: [SIGN_IN] });
    } catch (caught) {
      error = caught;
    }
    expect(error.message).toContain("exit code 3");
    expect(error.message).toContain("could not log in with ***");
    expect(error.message).not.toContain(SIGN_IN);
  });

  test("shows stdout when stderr says nothing, with secrets hidden there too", () => {
    const script = "console.log('refused ' + process.argv[1]); process.exit(1)";
    expect(() => node(script, [SIGN_OUT], { secrets: [SIGN_OUT] })).toThrow(/refused \*\*\*/);
    expect(() => node(script, [SIGN_OUT], { secrets: [SIGN_OUT] })).not.toThrow(new RegExp(SIGN_OUT));
  });

  test("hides a secret that straddles the cut in long output, because it hides before it cuts", () => {
    // 64 made-up characters with no doubled letter, so that any piece of it left behind would show. It is
    // put together from short pieces so that a secret scanner does not take the line for a real key.
    const secret = ["01234567", "89abcdef"].join("").repeat(4);
    // 300 + 64 + 1938 characters on stderr. The last 2000 of them start two characters into the secret,
    // which would leave 62 of its 64 characters if the cut were made first.
    const script = "console.error('x'.repeat(300) + process.argv[1] + 'y'.repeat(1938)); process.exit(2)";

    let error;
    try {
      node(script, [secret], { secrets: [secret] });
    } catch (caught) {
      error = caught;
    }

    for (const piece of [secret, secret.slice(2), secret.slice(0, 62), secret.slice(16, 48)]) {
      expect(error.message).not.toContain(piece);
    }
    for (let start = 0; start + 12 <= secret.length; start += 1) {
      expect(error.message).not.toContain(secret.slice(start, start + 12));
    }
    expect(error.message).toContain("***");
    expect(error.message).toContain("y".repeat(1900));
  });

  test("still shows only the end of output that is long", () => {
    let error;
    try {
      node("console.error('a'.repeat(3000) + 'THE END'); process.exit(1)");
    } catch (caught) {
      error = caught;
    }
    expect(error.message).toContain("THE END");
    expect(error.message.length).toBeLessThan(2500);
  });

  test("says so when the program is not there", () => {
    expect(() => runProgram("lendloop-no-such-program", [])).toThrow(/could not run lendloop-no-such-program/);
  });

  test("hands over each argument as it is, with no shell to read it", () => {
    const tricky = 'a b "c" $HOME & echo hi';
    expect(node("process.stdout.write(process.argv[1])", [tricky])).toBe(tricky);
  });
});

describe("convexVariableSetter", () => {
  let dir;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "lendloop-convex-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  // A stand-in for the Convex command line that records what it was given. `convex env set NAME` with
  // no value takes the value from stdin, which is what the real one does.
  function fakeConvexCli(body) {
    const cli = path.join(dir, "fake-convex.mjs");
    const seen = path.join(dir, "seen.json");
    writeFileSync(
      cli,
      `import { readFileSync, writeFileSync } from "node:fs";\n` +
        `const stdin = readFileSync(0, "utf8");\n` +
        `writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ argv: process.argv.slice(2), stdin }));\n` +
        body,
    );
    return { cli, seen: () => JSON.parse(readFileSync(seen, "utf8")) };
  }

  test("gives the value on stdin and only the name on the command line", () => {
    const { cli, seen } = fakeConvexCli("");

    convexVariableSetter([SIGN_OUT], cli)("N8N_TO_LENDLOOP_SECRET", SIGN_OUT);

    expect(seen()).toEqual({ argv: ["env", "set", "N8N_TO_LENDLOOP_SECRET"], stdin: SIGN_OUT });
  });

  test("with prod: true it sets the variable on the production deployment, the value still on stdin", () => {
    const { cli, seen } = fakeConvexCli("");

    convexVariableSetter([SIGN_OUT], cli, { prod: true })("N8N_TO_LENDLOOP_SECRET", SIGN_OUT);

    expect(seen()).toEqual({ argv: ["env", "set", "--prod", "N8N_TO_LENDLOOP_SECRET"], stdin: SIGN_OUT });
  });

  test("when Convex refuses, shows what it said with the secret hidden", () => {
    const { cli } = fakeConvexCli(`console.error("rejected " + stdin); process.exit(1);`);

    let error;
    try {
      convexVariableSetter([SIGN_OUT], cli)("N8N_TO_LENDLOOP_SECRET", SIGN_OUT);
    } catch (caught) {
      error = caught;
    }
    expect(error.message).toContain("rejected ***");
    expect(error.message).not.toContain(SIGN_OUT);
  });

  test("says to install the packages when the Convex command line is not there", () => {
    expect(() => convexVariableSetter([], path.join(dir, "missing.js"))("A", "b")).toThrow(/npm install/);
  });
});

describe("initEnv", () => {
  let dir;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "lendloop-init-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const example = SECRET_KEYS.map((key) => `# about ${key}\n${key}=`).join("\n") + "\nOPERATOR_EMAIL=\n";

  test("writes .env from the example with five fresh secrets, and returns only their names", () => {
    const examplePath = path.join(dir, ".env.example");
    const envPath = path.join(dir, ".env");
    writeFileSync(examplePath, example);

    const names = initEnv({ examplePath, envPath });

    expect(names).toEqual(SECRET_KEYS);
    const env = parseEnv(readFileSync(envPath, "utf8"));
    for (const key of SECRET_KEYS) expect(env[key]).toMatch(/^[0-9a-f]{64}$/);
    expect(new Set(SECRET_KEYS.map((key) => env[key])).size).toBe(5);
    expect(env.OPERATOR_EMAIL).toBe("");
    expect(readFileSync(envPath, "utf8")).toContain("# about POSTGRES_PASSWORD");
  });

  test("refuses when .env exists, and leaves it as it was", () => {
    const examplePath = path.join(dir, ".env.example");
    const envPath = path.join(dir, ".env");
    writeFileSync(examplePath, example);
    writeFileSync(envPath, "KEEP=me\n");

    expect(() => initEnv({ examplePath, envPath })).toThrow(/already exists/);
    expect(readFileSync(envPath, "utf8")).toBe("KEEP=me\n");
  });

  test("the real example holds all five secret names, so init cannot leave one out", () => {
    const names = Object.keys(parseEnv(readFileSync(ENV_EXAMPLE, "utf8")));
    for (const key of SECRET_KEYS) expect(names).toContain(key);
  });
});

describe("rotateSigningSecrets", () => {
  const before = [
    "# Top comment.",
    "POSTGRES_PASSWORD=" + hex("11"),
    "# Convex signs, n8n verifies.",
    "LENDLOOP_TO_N8N_SECRET=" + SIGN_IN,
    "# n8n signs, Convex verifies.",
    "N8N_TO_LENDLOOP_SECRET=" + SIGN_OUT,
    "OPERATOR_EMAIL=operator@lendloop.test",
    "",
  ].join("\n");

  test("writes two new signing secrets and keeps every other line and comment", () => {
    const after = rotateSigningSecrets(before);
    const was = before.split("\n");
    const now = after.split("\n");

    expect(now).toHaveLength(was.length);
    now.forEach((line, i) => {
      if (/^(LENDLOOP_TO_N8N_SECRET|N8N_TO_LENDLOOP_SECRET)=/.test(line)) {
        expect(line).not.toBe(was[i]);
      } else {
        expect(line).toBe(was[i]);
      }
    });
    const env = parseEnv(after);
    expect(env.LENDLOOP_TO_N8N_SECRET).toMatch(/^[0-9a-f]{64}$/);
    expect(env.N8N_TO_LENDLOOP_SECRET).toMatch(/^[0-9a-f]{64}$/);
    expect(env.LENDLOOP_TO_N8N_SECRET).not.toBe(env.N8N_TO_LENDLOOP_SECRET);
  });

  test("refuses an .env that lacks a signing secret, rather than leaving one unchanged", () => {
    expect(() => rotateSigningSecrets("POSTGRES_PASSWORD=x\n")).toThrow(/LENDLOOP_TO_N8N_SECRET/);
  });
});

describe("rotate", () => {
  let dir;
  let envPath;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "lendloop-rotate-"));
    envPath = path.join(dir, ".env");
    writeFileSync(
      envPath,
      ["# kept", "N8N_ENCRYPTION_KEY=" + hex("22"), "LENDLOOP_TO_N8N_SECRET=" + SIGN_IN, "N8N_TO_LENDLOOP_SECRET=" + SIGN_OUT, ""].join("\n"),
    );
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("writes new signing secrets, then hands them to n8n and then to Convex", () => {
    const order = [];
    const handed = [];

    rotate({
      envPath,
      log: () => {},
      applyToN8n: (env) => (order.push("n8n"), handed.push(env)),
      applyToConvex: (env) => (order.push("convex"), handed.push(env)),
    });

    const written = parseEnv(readFileSync(envPath, "utf8"));
    expect(order).toEqual(["n8n", "convex"]);
    expect(handed[0]).toEqual(written);
    expect(handed[1]).toEqual(written);
    expect(written.LENDLOOP_TO_N8N_SECRET).toMatch(/^[0-9a-f]{64}$/);
    expect(written.LENDLOOP_TO_N8N_SECRET).not.toBe(SIGN_IN);
    expect(written.N8N_TO_LENDLOOP_SECRET).not.toBe(SIGN_OUT);
    // Nothing else changed, and no half-written file is left beside it.
    expect(written.N8N_ENCRYPTION_KEY).toBe(hex("22"));
    expect(readFileSync(envPath, "utf8")).toContain("# kept");
    expect(readdirSync(dir)).toEqual([".env"]);
  });

  test("when n8n cannot take them, leaves Convex alone and says how to finish", () => {
    let convexCalled = false;

    let error;
    try {
      rotate({
        envPath,
        log: () => {},
        applyToN8n: () => {
          throw new Error("n8n is not running");
        },
        applyToConvex: () => {
          convexCalled = true;
        },
      });
    } catch (caught) {
      error = caught;
    }

    expect(convexCalled).toBe(false);
    expect(error.message).toContain("n8n is not running");
    expect(error.message).toMatch(/new secrets are in n8n\/\.env/);
    expect(parseEnv(readFileSync(envPath, "utf8")).LENDLOOP_TO_N8N_SECRET).not.toBe(SIGN_IN);
  });

  test("names what it wrote and never shows a value", () => {
    const lines = [];

    rotate({ envPath, log: (line) => lines.push(line), applyToN8n: () => {}, applyToConvex: () => {} });

    const said = lines.join("\n");
    expect(said).toContain("LENDLOOP_TO_N8N_SECRET");
    expect(said).toContain("N8N_TO_LENDLOOP_SECRET");
    expect(said).not.toMatch(/[0-9a-f]{64}/);
  });
});

// What `rotate` does with the new values once they are in the file: into n8n, then into Convex. Only the
// credentials go into n8n. The workflows hold no secrets, so importing them again would change nothing
// that is signed. Every n8n command takes about 25 seconds, during which n8n and Convex hold different
// secrets and turn each other's requests down, so the less of them there are the better. And it would
// need the operator's address, which has nothing to do with a secret.
describe("rotationSteps", () => {
  const stepsFor = (fake, { made = [], set = [] } = {}) =>
    rotationSteps({
      makeCompose: (env) => (made.push(["compose", env]), fake.compose),
      makeSetter: (env) => (made.push(["setter", env]), (name, value) => set.push([name, value])),
      log: () => {},
    });

  test("puts only the credentials into n8n, and needs no operator address", () => {
    const fake = fakeCompose();
    const { applyToN8n } = stepsFor(fake);

    applyToN8n(fakeEnv({ OPERATOR_EMAIL: "" }));

    const call = importCall(fake.calls, "import:credentials");
    const records = JSON.parse(fake.copied[inputOf(call)].content);
    expect(records.map((record) => record.id)).toEqual([
      CREDENTIAL_IDS.inboundSigning,
      CREDENTIAL_IDS.outboundSigning,
      CREDENTIAL_IDS.resend,
    ]);
    expect(importCall(fake.calls, "import:workflow")).toBeUndefined();
    expect(importCall(fake.calls, "publish:workflow")).toBeUndefined();
  });

  test("leaves the key in Resend API alone when it is there, as the n8n command does", () => {
    const fake = fakeCompose({ existing: [CREDENTIAL_IDS.resend] });

    stepsFor(fake).applyToN8n(fakeEnv());

    const records = JSON.parse(fake.copied[inputOf(importCall(fake.calls, "import:credentials"))].content);
    expect(records.map((record) => record.id)).not.toContain(CREDENTIAL_IDS.resend);
  });

  test("sets the four variables on Convex, in the order the convex command does", () => {
    const set = [];
    const { applyToConvex } = stepsFor(fakeCompose(), { set });

    applyToConvex(fakeEnv());

    expect(set.map(([name]) => name)).toEqual([
      "N8N_TO_LENDLOOP_SECRET",
      "N8N_WEBHOOK_BASE_URL",
      "APP_URL",
      "LENDLOOP_TO_N8N_SECRET",
    ]);
  });

  // An error from either command hides the secrets it was given, and these are the new ones.
  test("makes the compose and the setter from the new values, so those are the ones an error hides", () => {
    const made = [];
    const steps = stepsFor(fakeCompose(), { made });
    const env = fakeEnv();

    steps.applyToN8n(env);
    steps.applyToConvex(env);

    expect(made.map(([what]) => what)).toEqual(["compose", "setter"]);
    for (const [, given] of made) expect(given).toBe(env);
  });
});

describe("the next steps init prints", () => {
  test("go all the way: the address, the containers, n8n, the Resend key in the editor, then Convex", () => {
    const steps = [
      "OPERATOR_EMAIL",
      "docker compose up -d",
      "node scripts/automation.mjs n8n",
      "Resend",
      "node scripts/automation.mjs convex",
    ];
    let from = 0;
    for (const step of steps) {
      const at = INIT_NEXT_STEPS.indexOf(step, from);
      expect(at, `${step} comes after the step before it`).toBeGreaterThanOrEqual(from);
      from = at + step.length;
    }
  });

  test("say where the key is pasted, and hold no value", () => {
    expect(INIT_NEXT_STEPS).toContain("http://localhost:5678");
    expect(INIT_NEXT_STEPS).not.toMatch(/[0-9a-f]{32}/);
  });
});

describe("workflowSettings", () => {
  test("holds the three settings the workflow files are filled in with", () => {
    expect(workflowSettings(fakeEnv())).toEqual({
      LENDLOOP_API_URL: "http://host.docker.internal:3211",
      EMAIL_FROM: "LendLoop <hello@lendloop.test>",
      OPERATOR_EMAIL: "operator@lendloop.test",
    });
  });

  test.each([
    ["http://host.docker.internal:3211/", "http://host.docker.internal:3211"],
    ["http://host.docker.internal:3211///", "http://host.docker.internal:3211"],
    [" http://host.docker.internal:3211/\n", "http://host.docker.internal:3211"],
    ["http://host.docker.internal:3211/api/", "http://host.docker.internal:3211/api"],
  ])("takes the slashes and the spaces off the end of the API address %j", (given, used) => {
    expect(workflowSettings(fakeEnv({ LENDLOOP_API_URL: given })).LENDLOOP_API_URL).toBe(used);
  });

  test("leaves the sender and the operator's address as they are, and a missing setting missing", () => {
    const settings = workflowSettings({ EMAIL_FROM: " A <a@lendloop.test>/ ", OPERATOR_EMAIL: "b@lendloop.test/" });
    expect(settings).toEqual({
      LENDLOOP_API_URL: undefined,
      EMAIL_FROM: " A <a@lendloop.test>/ ",
      OPERATOR_EMAIL: "b@lendloop.test/",
    });
  });
});

describe("convexSettings", () => {
  test("sets the secret n8n signs with first, and the one Convex signs with last", () => {
    const settings = convexSettings(fakeEnv(), { inboundOnly: false });
    expect(settings.map(([name]) => name)).toEqual([
      "N8N_TO_LENDLOOP_SECRET",
      "N8N_WEBHOOK_BASE_URL",
      "APP_URL",
      "LENDLOOP_TO_N8N_SECRET",
    ]);
    expect(Object.fromEntries(settings)).toEqual({
      N8N_TO_LENDLOOP_SECRET: SIGN_OUT,
      N8N_WEBHOOK_BASE_URL: "http://localhost:5678/webhook",
      APP_URL: "http://localhost:3000",
      LENDLOOP_TO_N8N_SECRET: SIGN_IN,
    });
  });

  test("with --inbound-only sets only the secret n8n signs with, so nothing is sent", () => {
    expect(convexSettings(fakeEnv(), { inboundOnly: true })).toEqual([["N8N_TO_LENDLOOP_SECRET", SIGN_OUT]]);
  });

  test("refuses a signing secret that Convex would not accept, naming it but not showing it", () => {
    const env = fakeEnv({ LENDLOOP_TO_N8N_SECRET: "NOT-hex-" + SIGN_IN.slice(8) });
    expect(() => convexSettings(env, { inboundOnly: false })).toThrow(/LENDLOOP_TO_N8N_SECRET.*64 lowercase hex/);
    expect(() => convexSettings(env, { inboundOnly: false })).not.toThrow(/NOT-hex/);
  });

  test("refuses a missing address", () => {
    expect(() => convexSettings(fakeEnv({ APP_URL: "" }), { inboundOnly: false })).toThrow(/APP_URL/);
  });

  test("--inbound-only needs no addresses", () => {
    const env = fakeEnv({ APP_URL: "", N8N_WEBHOOK_BASE_URL: "", LENDLOOP_TO_N8N_SECRET: "" });
    expect(convexSettings(env, { inboundOnly: true })).toHaveLength(1);
  });
});

describe("credentialRecords", () => {
  const byId = (records) => Object.fromEntries(records.map((record) => [record.id, record]));

  test("the two signing credentials hold the two secrets, under the ids the workflows name", () => {
    const records = byId(credentialRecords(fakeEnv(), { resendExists: false }));
    expect(records[CREDENTIAL_IDS.inboundSigning].name).toBe("LendLoop inbound signing");
    expect(records[CREDENTIAL_IDS.outboundSigning].name).toBe("LendLoop outbound signing");
    expect(JSON.stringify(records[CREDENTIAL_IDS.inboundSigning].data)).toContain(SIGN_IN);
    expect(JSON.stringify(records[CREDENTIAL_IDS.inboundSigning].data)).not.toContain(SIGN_OUT);
    expect(JSON.stringify(records[CREDENTIAL_IDS.outboundSigning].data)).toContain(SIGN_OUT);
    expect(JSON.stringify(records[CREDENTIAL_IDS.outboundSigning].data)).not.toContain(SIGN_IN);
  });

  test("Resend API starts with an empty token, to be pasted in the editor", () => {
    const records = byId(credentialRecords(fakeEnv(), { resendExists: false }));
    expect(records[CREDENTIAL_IDS.resend].name).toBe("Resend API");
    expect(records[CREDENTIAL_IDS.resend].data).toEqual(expect.objectContaining({ token: "" }));
  });

  test("Resend API is left out once it exists, so a pasted key is never overwritten", () => {
    const ids = credentialRecords(fakeEnv(), { resendExists: true }).map((record) => record.id);
    expect(ids).toEqual([CREDENTIAL_IDS.inboundSigning, CREDENTIAL_IDS.outboundSigning]);
  });

  test("uses the credential type names n8n itself defines", () => {
    const records = byId(credentialRecords(fakeEnv(), { resendExists: false }));
    expect(records[CREDENTIAL_IDS.inboundSigning].type).toBe("crypto");
    expect(records[CREDENTIAL_IDS.outboundSigning].type).toBe("crypto");
    expect(records[CREDENTIAL_IDS.resend].type).toBe("httpBearerAuth");
  });
});

// A stand-in for `docker compose` that remembers what it was asked and what the files held when they
// were copied in. `existing` is the list of credentials n8n says it has.
function fakeCompose({ existing = [], failOn } = {}) {
  const calls = [];
  const copied = {};
  const compose = (args) => {
    calls.push(args);
    if (failOn && args.includes(failOn)) throw new Error(`${failOn} failed`);
    if (args[0] === "cp") {
      const [from, to] = args.slice(1);
      copied[to.replace(/^n8n:/, "")] = { from, content: readFileSync(from, "utf8") };
    }
    const asked = args.find((arg) => arg.startsWith("--id="))?.slice("--id=".length);
    if (args.includes("export:credentials")) {
      // What n8n does: an encrypted export when the credential is there, and an error when not.
      if (!existing.includes(asked)) {
        throw new Error("docker compose exec failed with exit code 1\nNo credentials found with specified filters");
      }
      return JSON.stringify([{ id: asked, name: "x", data: "encrypted", type: "x" }]);
    }
    return "";
  };
  return { compose, calls, copied };
}

const importCall = (calls, command) => calls.find((args) => args.includes(command));
const inputOf = (args) => args.find((arg) => arg.startsWith("--input=")).slice("--input=".length);

describe("withFileInContainer", () => {
  test("puts the file in the temp folder, copies it in, and removes it on both sides", () => {
    const { compose, calls, copied } = fakeCompose();
    let seenInside;

    const result = withFileInContainer(compose, "secret.json", '{"a":1}', (inside) => {
      seenInside = inside;
      return "done";
    });

    expect(result).toBe("done");
    const [containerPath, copy] = Object.entries(copied)[0];
    expect(containerPath).toBe(seenInside);
    expect(copy.content).toBe('{"a":1}');
    expect(path.resolve(copy.from).startsWith(path.resolve(tmpdir()))).toBe(true);
    expect(existsSync(copy.from)).toBe(false);
    expect(existsSync(path.dirname(copy.from))).toBe(false);
    const removal = calls.find((args) => args.includes("rm"));
    expect(removal).toEqual(expect.arrayContaining(["exec", "-T", "--user", "root", "n8n", "rm", "-f", containerPath]));
  });

  test("removes it on both sides when the work in between fails, and passes the failure on", () => {
    const { compose, calls, copied } = fakeCompose();

    expect(() =>
      withFileInContainer(compose, "secret.json", "{}", () => {
        throw new Error("import broke");
      }),
    ).toThrow("import broke");

    const [containerPath, copy] = Object.entries(copied)[0];
    expect(existsSync(copy.from)).toBe(false);
    expect(calls.some((args) => args.includes("rm") && args.includes(containerPath))).toBe(true);
  });

  test("removes the host copy even when the copy into the container fails", () => {
    const { compose, calls } = fakeCompose({ failOn: "cp" });
    const before = readdirSync(tmpdir()).filter((name) => name.startsWith("lendloop-n8n-"));

    expect(() => withFileInContainer(compose, "secret.json", "{}", () => "never")).toThrow("cp failed");

    const after = readdirSync(tmpdir()).filter((name) => name.startsWith("lendloop-n8n-"));
    expect(after).toEqual(before);
    expect(calls.some((args) => args.includes("rm"))).toBe(true);
  });

  test("still removes the host copy when removing the container copy fails, and keeps the first failure", () => {
    const { compose } = fakeCompose({ failOn: "rm" });
    const before = readdirSync(tmpdir()).filter((name) => name.startsWith("lendloop-n8n-"));

    expect(() =>
      withFileInContainer(compose, "secret.json", "{}", () => {
        throw new Error("import broke");
      }),
    ).toThrow("import broke");

    const after = readdirSync(tmpdir()).filter((name) => name.startsWith("lendloop-n8n-"));
    expect(after).toEqual(before);
  });

  // What the user is told when a copy cannot be deleted. The container copy holds the secrets in plain
  // text and stays in the container's writable layer, through a stop and a start, until it is deleted.
  const caught = (call) => {
    try {
      call();
    } catch (error) {
      return error;
    }
    return undefined;
  };
  const deleteCommand = (containerPath) => `docker compose exec --user root n8n rm -f ${containerPath}`;

  test("when the work went fine but the container copy cannot be deleted, fails, naming the file and how to delete it", () => {
    const { compose, copied } = fakeCompose({ failOn: "rm" });

    const error = caught(() =>
      withFileInContainer(compose, "credentials.json", `{"hmacSecret":"${SIGN_IN}"}`, () => "worked"),
    );

    expect(error).toBeInstanceOf(Error);
    const [containerPath, copy] = Object.entries(copied)[0];
    expect(error.message).toContain(containerPath);
    expect(error.message).toContain(deleteCommand(containerPath));
    expect(error.message).toMatch(/went through/);
    // It names the file and never what is in it.
    expect(error.message).not.toContain(SIGN_IN);
    // The copy on this PC is deleted all the same.
    expect(existsSync(copy.from)).toBe(false);
  });

  test("when the work failed and the container copy cannot be deleted either, the failure stays the main message and the way to delete the file follows", () => {
    const { compose, copied } = fakeCompose({ failOn: "rm" });

    const error = caught(() =>
      withFileInContainer(compose, "credentials.json", "{}", () => {
        throw new Error("import broke");
      }),
    );

    const [containerPath, copy] = Object.entries(copied)[0];
    expect(error.message.split("\n")[0]).toBe("import broke");
    expect(error.message).toContain(deleteCommand(containerPath));
    expect(existsSync(copy.from)).toBe(false);
  });

  test("a failure to delete the copy on this PC cannot hide the first failure or stop the container copy being deleted", () => {
    const { compose, calls, copied } = fakeCompose();
    let stuckFolder;
    const removeFolder = (folder) => {
      stuckFolder = folder;
      throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
    };

    try {
      const error = caught(() =>
        withFileInContainer(
          compose,
          "credentials.json",
          "{}",
          () => {
            throw new Error("import broke");
          },
          { removeFolder },
        ),
      );

      const [containerPath] = Object.keys(copied);
      expect(error.message.split("\n")[0]).toBe("import broke");
      expect(error.message).toContain(stuckFolder);
      expect(calls.some((args) => args.includes("rm") && args.includes(containerPath))).toBe(true);
    } finally {
      rmSync(stuckFolder, { recursive: true, force: true });
    }
  });

  test("when the work went fine but the copy on this PC cannot be deleted, fails, saying where it is", () => {
    const { compose } = fakeCompose();
    let stuckFolder;
    const removeFolder = (folder) => {
      stuckFolder = folder;
      throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });
    };

    try {
      const error = caught(() =>
        withFileInContainer(compose, "credentials.json", `{"hmacSecret":"${SIGN_IN}"}`, () => "worked", {
          removeFolder,
        }),
      );

      expect(error).toBeInstanceOf(Error);
      expect(error.message).toContain(stuckFolder);
      expect(error.message).toMatch(/went through/);
      expect(error.message).not.toContain(SIGN_IN);
    } finally {
      rmSync(stuckFolder, { recursive: true, force: true });
    }
  });

  test("returns what the work returned, and says nothing more, when both copies are deleted", () => {
    const { compose } = fakeCompose();

    expect(withFileInContainer(compose, "credentials.json", "{}", () => "worked")).toBe("worked");
  });
});

describe("runN8n", () => {
  let dir;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "lendloop-workflows-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const run = (fake, env, options = {}) => {
    const lines = [];
    runN8n({
      env,
      compose: fake.compose,
      workflowsDir: dir,
      log: (line) => lines.push(line),
      ...options,
    });
    return lines;
  };

  const writeWorkflow = (file, workflow) => writeFileSync(path.join(dir, file), JSON.stringify(workflow));

  test("--credentials-only imports the three credentials and needs no operator address", () => {
    const fake = fakeCompose();
    writeWorkflow("notify.json", { id: "lendloopNotify01", nodes: [] });

    const lines = run(fake, fakeEnv({ OPERATOR_EMAIL: "" }), { credentialsOnly: true });

    const call = importCall(fake.calls, "import:credentials");
    const records = JSON.parse(fake.copied[inputOf(call)].content);
    expect(records.map((record) => record.id)).toEqual([
      CREDENTIAL_IDS.inboundSigning,
      CREDENTIAL_IDS.outboundSigning,
      CREDENTIAL_IDS.resend,
    ]);
    expect(importCall(fake.calls, "import:workflow")).toBeUndefined();
    expect(importCall(fake.calls, "publish:workflow")).toBeUndefined();
    expect(lines.join("\n")).toMatch(/3 credentials/);
  });

  test("does not overwrite Resend API when n8n already has it", () => {
    const fake = fakeCompose({ existing: [CREDENTIAL_IDS.resend] });

    run(fake, fakeEnv(), { credentialsOnly: true });

    const call = importCall(fake.calls, "import:credentials");
    const records = JSON.parse(fake.copied[inputOf(call)].content);
    expect(records.map((record) => record.id)).toEqual([
      CREDENTIAL_IDS.inboundSigning,
      CREDENTIAL_IDS.outboundSigning,
    ]);
  });

  // Asking n8n whether Resend API is there can fail for a reason that has nothing to do with it: Docker
  // not answering, n8n still starting. Read as "it is not there", that would have the import write the
  // empty token over the key the operator pasted into the editor. So only n8n's own "no such
  // credential" says it is absent, and anything else stops the import before it writes.
  test("when n8n cannot say whether Resend API is there, it stops and imports nothing", () => {
    const fake = fakeCompose({ existing: [CREDENTIAL_IDS.resend], failOn: "export:credentials" });

    expect(() => run(fake, fakeEnv(), { credentialsOnly: true })).toThrow(/export:credentials failed/);

    expect(importCall(fake.calls, "import:credentials")).toBeUndefined();
  });

  test.each([
    "docker compose exec failed with exit code 1\nError response from daemon: container is not running",
    "could not run docker: ENOENT",
    "docker compose exec failed with exit code 1\nconnect ECONNREFUSED 127.0.0.1:5432",
    // Close to what n8n says when it is absent, but not that.
    "docker compose exec failed with exit code 1\nNo credentials found",
  ])("an error that is not n8n saying the credential is absent is not read as absent: %j", (message) => {
    const fake = fakeCompose();
    const compose = (args) => {
      if (args.includes("export:credentials")) {
        fake.calls.push(args);
        throw new Error(message);
      }
      return fake.compose(args);
    };

    expect(() => runN8n({ env: fakeEnv(), compose, credentialsOnly: true, workflowsDir: dir, log: () => {} })).toThrow(
      message,
    );

    expect(importCall(fake.calls, "import:credentials")).toBeUndefined();
  });

  test("refuses while the operator address is empty, before it has touched n8n", () => {
    const fake = fakeCompose();

    expect(() => run(fake, fakeEnv({ OPERATOR_EMAIL: "  " }))).toThrow(/OPERATOR_EMAIL/);
    expect(fake.calls).toEqual([]);
  });

  // The sender and the operator's address are written into double-quoted strings in three Code nodes of
  // the workflows. renderWorkflow escapes a value for the JSON file, which is right for the file and no
  // help to the code inside it: a quote or a backslash would end or bend the string, and a line break
  // would break it, when the node ran, long after the import. So these are refused at the import, by
  // the name of the setting. The credentials alone do not need them.
  const UNSAFE = [
    { what: "a double quote", value: 'Lend"Loop <hello@lendloop.test>' },
    { what: "a backslash", value: "Lend\\Loop <hello@lendloop.test>" },
    { what: "a line break", value: "Lend\nLoop <hello@lendloop.test>" },
    { what: "a carriage return", value: "Lend\rLoop <hello@lendloop.test>" },
    { what: "a tab", value: "Lend\tLoop <hello@lendloop.test>" },
    { what: "a null character", value: "Lend\u0000Loop <hello@lendloop.test>" },
    { what: "the last control character below a space", value: "Lend\u001fLoop <hello@lendloop.test>" },
  ];

  test.each(["EMAIL_FROM", "OPERATOR_EMAIL"].flatMap((name) => UNSAFE.map((row) => ({ name, ...row }))))(
    "refuses $name with $what in it, naming the setting and not the value, before n8n is touched",
    ({ name, value }) => {
      const fake = fakeCompose();

      let message = "";
      try {
        run(fake, fakeEnv({ [name]: value }));
      } catch (error) {
        message = error.message;
      }

      expect(message).toContain(name);
      // Nothing of what was in it, not even the harmless words round the character.
      for (const piece of ["Lend", "Loop", "hello", "lendloop.test"]) expect(message).not.toContain(piece);
      expect(fake.calls).toEqual([]);
    },
  );

  test.each(["EMAIL_FROM", "OPERATOR_EMAIL"])("lets the credentials go in with an unsafe %s, since no workflow is imported", (name) => {
    const fake = fakeCompose();

    run(fake, fakeEnv({ [name]: 'Lend"Loop\\' }), { credentialsOnly: true });

    expect(importCall(fake.calls, "import:credentials")).toBeDefined();
  });

  test("takes the sender and the address that have the other characters an address can have", () => {
    const fake = fakeCompose();
    writeWorkflow("notify.json", { id: "lendloopNotify01", nodes: [{ parameters: { from: "__EMAIL_FROM__", to: "__OPERATOR_EMAIL__" } }] });

    run(fake, fakeEnv({ EMAIL_FROM: "O'Neil Tools & Co <hello+tools@lendloop.test>", OPERATOR_EMAIL: "o.neil@lendloop.test" }));

    const [imported] = fake.calls.filter((args) => args.includes("import:workflow"));
    expect(JSON.parse(fake.copied[inputOf(imported)].content).nodes[0].parameters).toEqual({
      from: "O'Neil Tools & Co <hello+tools@lendloop.test>",
      to: "o.neil@lendloop.test",
    });
  });

  // The address of the API is put in front of other addresses ("<it>/automation/results"), so a slash at
  // its end would give two, and a 404 from every call the workflows make.
  test.each([
    "http://host.docker.internal:3211/",
    "http://host.docker.internal:3211///",
    "  http://host.docker.internal:3211/ \n",
    "http://host.docker.internal:3211",
  ])("the address of the API %j is used with no slash at the end", (url) => {
    const fake = fakeCompose();
    writeWorkflow("notify.json", {
      id: "lendloopNotify01",
      nodes: [{ parameters: { url: "__LENDLOOP_API_URL__/automation/results" } }],
    });

    run(fake, fakeEnv({ LENDLOOP_API_URL: url }));

    const [imported] = fake.calls.filter((args) => args.includes("import:workflow"));
    expect(JSON.parse(fake.copied[inputOf(imported)].content).nodes[0].parameters.url).toBe(
      "http://host.docker.internal:3211/automation/results",
    );
  });

  test("refuses a missing secret, naming it but never showing a value", () => {
    const fake = fakeCompose();

    expect(() => run(fake, fakeEnv({ LENDLOOP_TO_N8N_SECRET: "short" }), { credentialsOnly: true })).toThrow(
      /LENDLOOP_TO_N8N_SECRET/,
    );
    expect(() => run(fake, fakeEnv({ LENDLOOP_TO_N8N_SECRET: "short" }), { credentialsOnly: true })).not.toThrow(
      /short/,
    );
    expect(fake.calls).toEqual([]);
  });

  test("with no workflow files it still works, and says 0 workflows", () => {
    const fake = fakeCompose();

    const lines = run(fake, fakeEnv());

    expect(importCall(fake.calls, "import:credentials")).toBeDefined();
    expect(importCall(fake.calls, "import:workflow")).toBeUndefined();
    expect(lines.join("\n")).toMatch(/0 workflows/);
  });

  test("with no workflow folder at all, it also says 0 workflows", () => {
    const fake = fakeCompose();

    const lines = run(fake, fakeEnv(), { workflowsDir: path.join(dir, "missing") });

    expect(lines.join("\n")).toMatch(/0 workflows/);
  });

  test("fills in the placeholders, imports each workflow, then publishes them with the error workflow first", () => {
    const fake = fakeCompose();
    const workflow = (id) => ({ id, nodes: [{ parameters: { url: "__LENDLOOP_API_URL__/x", to: "__OPERATOR_EMAIL__" } }] });
    writeWorkflow("a-notify.json", workflow("lendloopNotify01"));
    writeWorkflow("b-remind.json", workflow("lendloopRemind01"));
    writeWorkflow("c-errors.json", workflow("lendloopErrors01"));
    writeFileSync(path.join(dir, "README.md"), "not a workflow");

    const lines = run(fake, fakeEnv());

    const imports = fake.calls.filter((args) => args.includes("import:workflow"));
    expect(imports).toHaveLength(3);
    const imported = imports.map((args) => JSON.parse(fake.copied[inputOf(args)].content));
    expect(imported.map((one) => one.id)).toEqual(["lendloopErrors01", "lendloopNotify01", "lendloopRemind01"]);
    for (const one of imported) {
      expect(one.nodes[0].parameters).toEqual({
        url: "http://host.docker.internal:3211/x",
        to: "operator@lendloop.test",
      });
    }
    const published = fake.calls.filter((args) => args.includes("publish:workflow"));
    expect(published.map((args) => args.find((arg) => arg.startsWith("--id=")))).toEqual([
      "--id=lendloopErrors01",
      "--id=lendloopNotify01",
      "--id=lendloopRemind01",
    ]);
    expect(lines.join("\n")).toMatch(/3 workflows/);
    // Every file that carried the operator's address is gone from the host.
    for (const { from } of Object.values(fake.copied)) expect(existsSync(from)).toBe(false);
  });

  test("a workflow that cannot be filled in stops everything, with n8n left untouched", () => {
    const fake = fakeCompose();
    writeWorkflow("notify.json", { id: "lendloopNotify01", nodes: [{ url: "__NOT_A_THING__" }] });

    expect(() => run(fake, fakeEnv())).toThrow(/notify\.json.*__NOT_A_THING__/);
    expect(fake.calls).toEqual([]);
  });

  test("a workflow with no id is refused, with n8n left untouched", () => {
    const fake = fakeCompose();
    writeWorkflow("notify.json", { nodes: [] });

    expect(() => run(fake, fakeEnv())).toThrow(/notify\.json.*id/);
    expect(fake.calls).toEqual([]);
  });

  test("a file that is not JSON is refused, with n8n left untouched", () => {
    const fake = fakeCompose();
    writeFileSync(path.join(dir, "notify.json"), "{ nope");

    expect(() => run(fake, fakeEnv())).toThrow(/notify\.json.*JSON/);
    expect(fake.calls).toEqual([]);
  });
});

describe("the compose file", () => {
  // Without its comments, which talk about the very things the tests below keep out of the file.
  const compose = readFileSync(COMPOSE_FILE, "utf8").replace(/(^|\s)#.*$/gm, "");

  // The text of one service: its name at two spaces, then everything indented deeper.
  const service = (name) => {
    const match = compose.match(new RegExp(`^  ${name}:\\n((?:    .*\\n|\\n)+)`, "m"));
    if (!match) throw new Error(`no service ${name}`);
    return match[1];
  };

  test("values reach the containers by substitution from .env, never through env_file", () => {
    expect(compose).not.toMatch(/env_file/);
  });

  test("every variable the compose file substitutes is a name in .env.example", () => {
    const names = Object.keys(parseEnv(readFileSync(ENV_EXAMPLE, "utf8")));
    const used = [...compose.matchAll(/\$\{([A-Z][A-Z0-9_]*)/g)].map((match) => match[1]);
    expect(used.length).toBeGreaterThan(0);
    for (const name of used) expect(names).toContain(name);
  });

  test("neither the signing secrets nor the operator's address reach a container", () => {
    for (const name of ["LENDLOOP_TO_N8N_SECRET", "N8N_TO_LENDLOOP_SECRET", "OPERATOR_EMAIL", "EMAIL_FROM"]) {
      expect(compose).not.toContain(name);
    }
  });

  test("every published port is bound to 127.0.0.1, and Postgres publishes none", () => {
    const published = [...compose.matchAll(/^ +ports:\n((?: +- .*\n)+)/gm)]
      .flatMap((block) => block[1].trim().split("\n"))
      .map((line) => line.trim().replace(/^- /, "").replace(/^["']|["']$/g, ""));
    expect(published.length).toBeGreaterThan(0);
    for (const port of published) expect(port).toMatch(/^127\.0\.0\.1:/);
    expect(service("postgres")).not.toMatch(/^ {4}ports:/m);
  });

  // The runner is shut down after 15 seconds without work, and started again by the next task. Starting it
  // takes about 3 seconds, and a webhook waits for it twice before n8n answers, while Convex gives a
  // request 10 seconds. A value of 0 turns the shutdown off, so the runner is there when it is needed.
  test("the task runner is kept running, so the first webhook after a pause does not wait for it to start", () => {
    expect(service("runners")).toMatch(/^ {6}N8N_RUNNERS_AUTO_SHUTDOWN_TIMEOUT: "0"$/m);
  });

  test("images are pinned to a version, not to latest", () => {
    const images = [...compose.matchAll(/^\s+image:\s*(\S+)/gm)].map((match) => match[1]);
    expect(images).toHaveLength(3);
    for (const image of images) expect(image).toMatch(/:\d+\.\d+/);
  });
});

describe("the command", () => {
  const run = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8" });

  test("with no command, says how to use it and fails", () => {
    const result = run();
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/Usage: node scripts\/automation\.mjs/);
  });

  test("with a command it does not know, says so and fails", () => {
    const result = run("explode");
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/unknown command/i);
  });
});

// The tests below start a node process for each command line they stand in for, and a busy machine starts those
// slowly.
vi.setConfig({ testTimeout: 30_000 });

// ---- live-secrets: the secrets of the n8n host, written to Parameter Store and Convex ----------
//
// The plan's test line says "six SecureStrings"; its interface text lists five secrets (the n8n encryption
// key, the Postgres password, the runners token and the two signing secrets) and says the Resend key is never
// handled here. These tests follow the interface text: five SecureStrings and three Strings.

const LIVE_PATH = "/lendloop/n8n/";
const LIVE_SECRET_NAMES = SECRET_KEYS;
const LIVE_SETTING_NAMES = ["LENDLOOP_API_URL", "EMAIL_FROM", "OPERATOR_EMAIL"];
const LIVE_ALL = [...LIVE_SECRET_NAMES, ...LIVE_SETTING_NAMES];
const SIGNING_NAMES = ["LENDLOOP_TO_N8N_SECRET", "N8N_TO_LENDLOOP_SECRET"];

const LIVE_FLAGS = [
  ["--profile", "test-profile"],
  ["--region", "us-east-1"],
  ["--operator-email", "operator@lendloop.test"],
  ["--email-from", "LendLoop <notifications@lendloop.test>"],
  ["--convex-site-url", "https://example-deployment-123.convex.site"],
];
const flagList = (pairs = LIVE_FLAGS) => pairs.flat();
const without = (flag) => LIVE_FLAGS.filter(([name]) => name !== flag);
const withValue = (flag, value) => LIVE_FLAGS.map(([name, was]) => [name, name === flag ? value : was]);
const LIVE_SETTINGS = {
  profile: "test-profile",
  region: "us-east-1",
  operatorEmail: "operator@lendloop.test",
  emailFrom: "LendLoop <notifications@lendloop.test>",
  convexSiteUrl: "https://example-deployment-123.convex.site",
};

// Made-up secrets, one after the other, each 64 lowercase hex digits and none alike.
const secretSequence = () => {
  const pairs = ["a1", "b2", "c3", "d4", "e5", "f6", "a7", "b8"];
  let next = 0;
  return () => hex(pairs[next++ % pairs.length]);
};

describe("parseLiveSecretsArgs", () => {
  test("reads the flags it is given", () => {
    expect(parseLiveSecretsArgs(flagList())).toEqual({ ...LIVE_SETTINGS, rotateSigning: false });
  });

  test("reads --flag=value as well", () => {
    const args = LIVE_FLAGS.map(([name, value]) => `${name}=${value}`);
    expect(parseLiveSecretsArgs(args)).toEqual({ ...LIVE_SETTINGS, rotateSigning: false });
  });

  test("takes the slashes off the end of the Convex site address", () => {
    for (const given of ["https://x-1.convex.site/", "https://x-1.convex.site///"]) {
      expect(parseLiveSecretsArgs(flagList(withValue("--convex-site-url", given))).convexSiteUrl).toBe(
        "https://x-1.convex.site",
      );
    }
  });

  test.each(LIVE_FLAGS.map(([name]) => name))("a missing %s is named", (flag) => {
    expect(() => parseLiveSecretsArgs(flagList(without(flag)))).toThrow(new RegExp(`missing ${flag}`));
  });

  test("a flag with no value after it", () => {
    expect(() => parseLiveSecretsArgs(["--profile"])).toThrow(/--profile.*value/);
    expect(() => parseLiveSecretsArgs(["--profile", "--region", "us-east-1"])).toThrow(/--profile.*value/);
  });

  test("a flag it does not know, and a stray word", () => {
    expect(() => parseLiveSecretsArgs([...flagList(), "--force"])).toThrow(/unknown option --force/);
    expect(() => parseLiveSecretsArgs([...flagList(), "extra"])).toThrow(/unexpected argument/);
  });

  test("a flag given twice", () => {
    expect(() => parseLiveSecretsArgs([...flagList(), "--region", "eu-west-1"])).toThrow(/--region.*twice/);
  });

  test.each([
    ["--region", "us east 1"],
    ["--region", "mars"],
    ["--region", ""],
    ["--profile", ""],
    ["--profile", "a b"],
    ["--profile", "p\nq"],
    ["--operator-email", "not-an-address"],
    ["--operator-email", 'a"b@lendloop.test'],
    ["--operator-email", "a b@lendloop.test"],
    ["--operator-email", "a'b@lendloop.test"],
    ["--operator-email", "a@lendloop.test\n"],
    ["--email-from", 'Lend"Loop <a@lendloop.test>'],
    ["--email-from", "Lend\\Loop <a@lendloop.test>"],
    ["--email-from", "Lend'Loop <a@lendloop.test>"],
    ["--email-from", "Lend\nLoop <a@lendloop.test>"],
    ["--email-from", "Lend\tLoop <a@lendloop.test>"],
    ["--email-from", "no address in this one"],
    ["--email-from", "Léndloop <a@lendloop.test>"],
    ["--operator-email", "ünï@lendloop.test"],
    ["--convex-site-url", "http://x-1.convex.site"],
    ["--convex-site-url", "https://x-1.convex.site/path"],
    ["--convex-site-url", "https://x-1.convex.site?a=1"],
    ["--convex-site-url", "https://x-1.convex.site#top"],
    ["--convex-site-url", "https://user:pw@x-1.convex.site"],
    ["--convex-site-url", "not a url"],
  ])("refuses %s %j, naming the flag and never showing the value", (flag, value) => {
    let error;
    try {
      parseLiveSecretsArgs(flagList(withValue(flag, value)));
    } catch (caught) {
      error = caught;
    }
    expect(error, `${flag} ${JSON.stringify(value)} was accepted`).toBeInstanceOf(Error);
    expect(error.message).toContain(flag);
    if (value.trim() !== "") expect(error.message).not.toContain(value.trim());
  });

  describe("--rotate-signing", () => {
    const base = [
      ["--profile", "test-profile"],
      ["--region", "us-east-1"],
    ];

    test("needs only the profile and the region", () => {
      expect(parseLiveSecretsArgs([...flagList(base), "--rotate-signing"])).toEqual({
        profile: "test-profile",
        region: "us-east-1",
        operatorEmail: undefined,
        emailFrom: undefined,
        convexSiteUrl: undefined,
        rotateSigning: true,
      });
    });

    test.each(["--operator-email", "--email-from", "--convex-site-url"])("refuses %s, which it would not touch", (flag) => {
      const value = LIVE_FLAGS.find(([name]) => name === flag)[1];
      expect(() => parseLiveSecretsArgs([...flagList(base), flag, value, "--rotate-signing"])).toThrow(
        new RegExp(`--rotate-signing.*${flag}`),
      );
    });

    test("still needs the profile and the region", () => {
      expect(() => parseLiveSecretsArgs(["--rotate-signing"])).toThrow(/missing --profile/);
    });
  });
});

// A stand-in for Parameter Store and Convex that remembers every call. `existing` are the names that are
// already in Parameter Store (their value is "old-<name>").
function fakeLive({ existing = [], failPut, failConvex } = {}) {
  const store = new Map(existing.map((name) => [name, `old-${name}`]));
  const calls = [];
  const convex = new Map();
  const convexCalls = [];
  const ssm = {
    listNames(prefix) {
      calls.push(["list", prefix]);
      return [...store.keys()].filter((name) => name.startsWith(prefix));
    },
    put({ name, value, type, overwrite }) {
      calls.push(["put", name, type, overwrite]);
      if (failPut?.(name)) throw new Error(`put of ${name} failed`);
      if (store.has(name) && !overwrite) throw new Error("ParameterAlreadyExists");
      store.set(name, value);
    },
  };
  const setConvexVariable = (name, value) => {
    convexCalls.push(name);
    if (failConvex?.(name)) throw new Error(`convex refused ${name}`);
    convex.set(name, value);
  };
  return { ssm, store, calls, setConvexVariable, convex, convexCalls };
}

function runLive({ rotateSigning = false, settings = LIVE_SETTINGS, ...fakeOptions } = {}) {
  const fake = fakeLive(fakeOptions);
  const lines = [];
  const hidden = [];
  let error;
  try {
    runLiveSecrets({
      settings,
      rotateSigning,
      ssm: fake.ssm,
      setConvexVariable: fake.setConvexVariable,
      generate: secretSequence(),
      log: (line) => lines.push(line),
      hidden,
    });
  } catch (caught) {
    error = caught;
  }
  return { ...fake, lines, error, hidden };
}

const puts = (calls) => calls.filter(([what]) => what === "put");
const at = (name) => `${LIVE_PATH}${name}`;

describe("runLiveSecrets", () => {
  test("uses the path the instance role may read", () => {
    expect(LIVE_PARAMETER_PATH).toBe(LIVE_PATH);
  });

  test("the three plain settings are the three placeholders of the workflows", () => {
    expect(WORKFLOW_TOKENS).toEqual(LIVE_SETTING_NAMES);
  });

  test("creates the five secrets as SecureStrings and the three settings as Strings, and overwrites nothing", () => {
    const { error, calls } = runLive();

    expect(error).toBeUndefined();
    const written = puts(calls);
    expect(written.filter(([, , type]) => type === "SecureString").map(([, name]) => name).sort()).toEqual(
      LIVE_SECRET_NAMES.map(at).sort(),
    );
    expect(written.filter(([, , type]) => type === "String").map(([, name]) => name).sort()).toEqual(
      LIVE_SETTING_NAMES.map(at).sort(),
    );
    expect(written).toHaveLength(8);
    expect(written.every(([, , , overwrite]) => overwrite === false)).toBe(true);
  });

  test("writes the secrets in the order of SECRET_KEYS, the encryption key among the first", () => {
    const { calls } = runLive();
    expect(puts(calls).map(([, name]) => name)).toEqual([...LIVE_SECRET_NAMES, ...LIVE_SETTING_NAMES].map(at));
  });

  test("the secrets are made up here: 64 lowercase hex digits each, none alike", () => {
    const { store } = runLive();
    const values = LIVE_SECRET_NAMES.map((name) => store.get(at(name)));
    for (const value of values) expect(value).toMatch(/^[0-9a-f]{64}$/);
    expect(new Set(values).size).toBe(LIVE_SECRET_NAMES.length);
  });

  test("with the real generator the secrets are different on each run", () => {
    const first = fakeLive();
    const second = fakeLive();
    for (const fake of [first, second]) {
      runLiveSecrets({
        settings: LIVE_SETTINGS,
        ssm: fake.ssm,
        setConvexVariable: fake.setConvexVariable,
        log: () => {},
        hidden: [],
      });
    }
    for (const name of LIVE_SECRET_NAMES) expect(first.store.get(at(name))).not.toBe(second.store.get(at(name)));
  });

  test("the three settings hold what was given", () => {
    const { store } = runLive();
    expect(store.get(at("OPERATOR_EMAIL"))).toBe(LIVE_SETTINGS.operatorEmail);
    expect(store.get(at("EMAIL_FROM"))).toBe(LIVE_SETTINGS.emailFrom);
    expect(store.get(at("LENDLOOP_API_URL"))).toBe(LIVE_SETTINGS.convexSiteUrl);
  });

  test("sets the two signing secrets on Convex: the same two values that are in Parameter Store", () => {
    const { store, convex, convexCalls } = runLive();

    expect([...convex.keys()].sort()).toEqual([...SIGNING_NAMES].sort());
    for (const name of SIGNING_NAMES) {
      expect(convex.get(name)).toBe(store.get(at(name)));
      expect(convex.get(name)).toMatch(/^[0-9a-f]{64}$/);
    }
    // The secret n8n signs with first, so Convex can accept n8n's calls before it sends any of its own.
    expect(convexCalls).toEqual(["N8N_TO_LENDLOOP_SECRET", "LENDLOOP_TO_N8N_SECRET"]);
  });

  test("the two signing secrets are not the n8n key, the database password or the runners token", () => {
    const { store, convex } = runLive();
    const others = ["POSTGRES_PASSWORD", "N8N_ENCRYPTION_KEY", "N8N_RUNNERS_AUTH_TOKEN"].map((name) => store.get(at(name)));
    for (const value of convex.values()) expect(others).not.toContain(value);
  });

  test("touches Convex only after Parameter Store holds all eight", () => {
    const order = [];
    const fake = fakeLive();
    const ssm = { ...fake.ssm, put: (args) => (order.push("aws"), fake.ssm.put(args)) };
    runLiveSecrets({
      settings: LIVE_SETTINGS,
      ssm,
      setConvexVariable: (name, value) => (order.push("convex"), fake.setConvexVariable(name, value)),
      generate: secretSequence(),
      log: () => {},
      hidden: [],
    });
    expect(order).toEqual([...Array(8).fill("aws"), "convex", "convex"]);
  });

  test("looks for what is already there under the path before it writes anything", () => {
    const { calls } = runLive();
    expect(calls[0]).toEqual(["list", LIVE_PATH]);
  });

  describe("what it says at the end", () => {
    test("the last line names the region the parameters went to, and that the instance must read the same one", () => {
      const { lines } = runLive();
      const last = lines.at(-1);
      expect(last).toContain(LIVE_SETTINGS.region);
      expect(last).toMatch(/instance/i);
      expect(last).toMatch(/ami\.json|stack/);
    });

    test("the last line names the region of a rotation too", () => {
      const { lines } = runLive({ rotateSigning: true, existing: LIVE_ALL.map(at) });
      expect(lines.at(-1)).toContain(LIVE_SETTINGS.region);
    });

    test("the region is the one that was given, not a default", () => {
      const { lines } = runLive({ settings: { ...LIVE_SETTINGS, region: "eu-west-2" } });
      expect(lines.at(-1)).toContain("eu-west-2");
      expect(lines.join("\n")).not.toContain("us-east-1");
    });

    test("a first run says how to change the three plain settings later, with names and no value", () => {
      const { lines, store } = runLive();
      const said = lines.join("\n");
      for (const name of LIVE_SETTING_NAMES) expect(said).toContain(name);
      expect(said).toContain("--overwrite");
      expect(said).toContain("provision.sh");
      expect(said).toContain(LIVE_SETTINGS.profile);
      for (const value of store.values()) expect(said).not.toContain(value);
    });

    test("a rotation does not repeat that, and does not name the other parameters", () => {
      const { lines } = runLive({ rotateSigning: true, existing: LIVE_ALL.map(at) });
      const said = lines.join("\n");
      expect(said).not.toContain("--overwrite");
      for (const name of LIVE_SETTING_NAMES) expect(said).not.toContain(name);
    });
  });

  test("prints the names it wrote and never a value, not even a setting", () => {
    const { lines, store, hidden } = runLive();
    const said = lines.join("\n");

    for (const name of LIVE_ALL) expect(said).toContain(name);
    expect(said).toContain("Convex");
    for (const value of store.values()) expect(said).not.toContain(value);
    expect(said).not.toMatch(/[0-9a-f]{32}/);
    expect(said).not.toContain("lendloop.test");
    expect(said).not.toContain("convex.site");
    // The secrets are handed over to be hidden from anything the command lines print.
    for (const name of LIVE_SECRET_NAMES) expect(hidden).toContain(store.get(at(name)));
  });

  describe("an existing parameter is never replaced", () => {
    test.each(LIVE_ALL)("with %s already there nothing is written and nothing is sent", (name) => {
      const { error, calls, store, convexCalls } = runLive({ existing: [at(name)] });

      expect(error).toBeInstanceOf(Error);
      expect(error.message).toContain(name);
      expect(error.message).toMatch(/nothing was written/i);
      expect(error.message).toContain("--rotate-signing");
      expect(puts(calls)).toEqual([]);
      expect(convexCalls).toEqual([]);
      expect(store.get(at(name))).toBe(`old-${at(name)}`);
    });

    test("says how to start again when an earlier run stopped half way", () => {
      const { error } = runLive({ existing: [at("POSTGRES_PASSWORD"), at("N8N_ENCRYPTION_KEY")] });
      expect(error.message).toContain("POSTGRES_PASSWORD");
      expect(error.message).toContain("N8N_ENCRYPTION_KEY");
      expect(error.message).toMatch(/delete-parameter/);
    });

    test("a parameter under another path is none of its business", () => {
      const fake = fakeLive({ existing: ["/other/n8n/POSTGRES_PASSWORD"] });
      runLiveSecrets({
        settings: LIVE_SETTINGS,
        ssm: fake.ssm,
        setConvexVariable: fake.setConvexVariable,
        generate: secretSequence(),
        log: () => {},
        hidden: [],
      });
      expect(fake.store.get("/other/n8n/POSTGRES_PASSWORD")).toBe("old-/other/n8n/POSTGRES_PASSWORD");
      expect(puts(fake.calls)).toHaveLength(8);
    });
  });

  describe("when something fails half way", () => {
    test("Parameter Store: says what was made and what failed, sends nothing to Convex, shows no secret", () => {
      const { error, convexCalls, store } = runLive({ failPut: (name) => name.endsWith("N8N_RUNNERS_AUTH_TOKEN") });

      expect(error.message).toContain("N8N_RUNNERS_AUTH_TOKEN");
      expect(error.message).toContain("POSTGRES_PASSWORD");
      expect(error.message).toContain("N8N_ENCRYPTION_KEY");
      expect(error.message).toMatch(/delete-parameter/);
      expect(convexCalls).toEqual([]);
      for (const value of store.values()) expect(error.message).not.toContain(value);
    });

    test("Convex: says that Parameter Store is written and Convex is not, and what to do", () => {
      const { error, store } = runLive({ failConvex: (name) => name === "N8N_TO_LENDLOOP_SECRET" });

      expect(error.message).toContain("convex refused N8N_TO_LENDLOOP_SECRET");
      expect(error.message).toMatch(/Parameter Store is written/i);
      expect(error.message).toContain("--rotate-signing");
      for (const value of store.values()) expect(error.message).not.toContain(value);
    });

    test("Convex fails on the second variable: says so", () => {
      const { error, convex } = runLive({ failConvex: (name) => name === "LENDLOOP_TO_N8N_SECRET" });
      expect(error.message).toContain("convex refused LENDLOOP_TO_N8N_SECRET");
      expect([...convex.keys()]).toEqual(["N8N_TO_LENDLOOP_SECRET"]);
    });
  });

  describe("--rotate-signing", () => {
    test("replaces only the two signing secrets, as overwrites, and puts the same two values on Convex", () => {
      const { error, calls, store, convex } = runLive({ rotateSigning: true, existing: LIVE_ALL.map(at) });

      expect(error).toBeUndefined();
      const written = puts(calls);
      expect(written.map(([, name]) => name).sort()).toEqual(SIGNING_NAMES.map(at).sort());
      expect(written.every(([, , type, overwrite]) => type === "SecureString" && overwrite === true)).toBe(true);
      for (const name of LIVE_ALL.filter((one) => !SIGNING_NAMES.includes(one))) {
        expect(store.get(at(name))).toBe(`old-${at(name)}`);
      }
      for (const name of SIGNING_NAMES) {
        expect(store.get(at(name))).toMatch(/^[0-9a-f]{64}$/);
        expect(convex.get(name)).toBe(store.get(at(name)));
      }
      expect([...convex.keys()].sort()).toEqual([...SIGNING_NAMES].sort());
    });

    test("sets Convex in the same order as the first run", () => {
      const { convexCalls } = runLive({ rotateSigning: true, existing: LIVE_ALL.map(at) });
      expect(convexCalls).toEqual(["N8N_TO_LENDLOOP_SECRET", "LENDLOOP_TO_N8N_SECRET"]);
    });

    test("needs no settings, and ignores any it was given", () => {
      const { error, calls } = runLive({
        rotateSigning: true,
        existing: LIVE_ALL.map(at),
        settings: { profile: "p", region: "us-east-1" },
      });
      expect(error).toBeUndefined();
      expect(puts(calls)).toHaveLength(2);
    });

    test.each(LIVE_ALL)("refuses when %s is missing, and writes nothing", (missing) => {
      const { error, calls, convexCalls } = runLive({
        rotateSigning: true,
        existing: LIVE_ALL.filter((name) => name !== missing).map(at),
      });

      expect(error.message).toContain(missing);
      expect(error.message).toMatch(/without --rotate-signing/);
      expect(puts(calls)).toEqual([]);
      expect(convexCalls).toEqual([]);
    });

    test("on an account with nothing yet, refuses and creates nothing", () => {
      const { error, calls } = runLive({ rotateSigning: true });
      expect(error.message).toMatch(/without --rotate-signing/);
      expect(puts(calls)).toEqual([]);
    });

    test("prints the two names, no value, and says n8n still holds the old ones", () => {
      const { lines, store } = runLive({ rotateSigning: true, existing: LIVE_ALL.map(at) });
      const said = lines.join("\n");

      for (const name of SIGNING_NAMES) expect(said).toContain(name);
      for (const name of LIVE_ALL.filter((one) => !SIGNING_NAMES.includes(one))) expect(said).not.toContain(name);
      for (const value of store.values()) expect(said).not.toContain(value);
      expect(said).toMatch(/n8n/);
    });

    test("when Convex fails, says to run it again", () => {
      const { error } = runLive({ rotateSigning: true, existing: LIVE_ALL.map(at), failConvex: () => true });
      expect(error.message).toMatch(/Parameter Store is written/i);
      expect(error.message).toMatch(/--rotate-signing again/);
    });
  });
});

// A stand-in for the AWS command line, run by node. It remembers every call (the arguments, the environment
// that matters, and the content and mode of any file named in a file:// argument at the moment of the call)
// and keeps a small Parameter Store of its own. FAKE_AWS_FAIL makes calls fail, echoing the value, which the
// real one does not do: it is there to show that this script would hide it all the same. "put" fails only
// the put-parameter calls.
function fakeAwsCli(dir) {
  const cli = path.join(dir, "fake-aws.mjs");
  const calls = path.join(dir, "aws-calls.jsonl");
  const storeFile = path.join(dir, "aws-store.json");
  writeFileSync(storeFile, "{}");
  const source = [
    'import { appendFileSync, readFileSync, statSync, writeFileSync } from "node:fs";',
    'import path from "node:path";',
    "const argv = process.argv.slice(2);",
    "const flag = (name) => { const i = argv.indexOf(name); return i === -1 ? undefined : argv[i + 1]; };",
    `const storeFile = ${JSON.stringify(storeFile)};`,
    "const store = JSON.parse(readFileSync(storeFile, 'utf8'));",
    "const record = { argv, pager: process.env.AWS_PAGER, files: {} };",
    "for (const arg of argv) {",
    "  if (arg.startsWith('file://')) {",
    "    const file = arg.slice('file://'.length);",
    "    record.files[file] = { content: readFileSync(file, 'utf8'), mode: statSync(file).mode & 0o777, dirMode: statSync(path.dirname(file)).mode & 0o777 };",
    "  }",
    "}",
    `appendFileSync(${JSON.stringify(calls)}, JSON.stringify(record) + '\\n');`,
    "const valueOf = () => { const arg = flag('--value'); return arg && arg.startsWith('file://') ? record.files[arg.slice('file://'.length)].content : arg; };",
    "const failing = process.env.FAKE_AWS_FAIL && (process.env.FAKE_AWS_FAIL !== 'put' || argv[1] === 'put-parameter');",
    "if (failing) { console.error('An error occurred (AccessDenied) when calling the operation, value was ' + valueOf()); process.exit(254); }",
    "if (argv[0] === 'ssm' && argv[1] === 'describe-parameters') {",
    "  const prefix = (flag('--parameter-filters') || '').match(/Values=([^,]+)/)?.[1] ?? '';",
    "  console.log(JSON.stringify(Object.keys(store).filter((name) => name.startsWith(prefix))));",
    "  process.exit(0);",
    "}",
    "if (argv[0] === 'ssm' && argv[1] === 'put-parameter') {",
    "  const name = flag('--name');",
    "  if (store[name] !== undefined && !argv.includes('--overwrite')) {",
    "    console.error('An error occurred (ParameterAlreadyExists) when calling the PutParameter operation: it exists, new value ' + valueOf());",
    "    process.exit(254);",
    "  }",
    "  store[name] = { value: valueOf(), type: flag('--type'), tags: flag('--tags') ?? null };",
    "  writeFileSync(storeFile, JSON.stringify(store));",
    "  console.log(JSON.stringify({ Version: 1, Tier: 'Standard' }));",
    "  process.exit(0);",
    "}",
    "console.error('fake aws: no such command ' + argv.join(' '));",
    "process.exit(2);",
  ].join("\n");
  writeFileSync(cli, source);
  return {
    cli,
    calls: () =>
      readFileSync(calls, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line)),
    store: () => JSON.parse(readFileSync(storeFile, "utf8")),
    seed: (entries) => writeFileSync(storeFile, JSON.stringify(entries)),
  };
}

// A stand-in for the Convex command line that keeps every call: the arguments and what came in on stdin.
function fakeConvexRecorder(dir, { failOn } = {}) {
  const cli = path.join(dir, "fake-convex-recorder.mjs");
  const calls = path.join(dir, "convex-calls.jsonl");
  writeFileSync(
    cli,
    [
      'import { appendFileSync, readFileSync } from "node:fs";',
      "const stdin = readFileSync(0, 'utf8');",
      `appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ argv: process.argv.slice(2), stdin }) + '\\n');`,
      failOn ? `if (process.argv.includes(${JSON.stringify(failOn)})) { console.error('rejected ' + stdin); process.exit(1); }` : "",
    ].join("\n"),
  );
  return {
    cli,
    calls: () =>
      existsSync(calls)
        ? readFileSync(calls, "utf8")
            .trim()
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line))
        : [],
  };
}

const leftoverSecretFolders = () => readdirSync(tmpdir()).filter((name) => name.startsWith("lendloop-ssm-")).sort();

describe("awsParameterStore", () => {
  let dir;
  let aws;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "lendloop-aws-"));
    aws = fakeAwsCli(dir);
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    delete process.env.FAKE_AWS_FAIL;
  });

  const store = (options = {}) =>
    awsParameterStore({ profile: "test-profile", region: "us-east-1", command: process.execPath, commandArgs: [aws.cli], ...options });

  describe("put", () => {
    test("the value is in a file the command line points at, and never on the command line", () => {
      const before = leftoverSecretFolders();

      store().put({ name: at("N8N_ENCRYPTION_KEY"), value: SIGN_IN, type: "SecureString", overwrite: false });

      const [call] = aws.calls();
      expect(JSON.stringify(call.argv)).not.toContain(SIGN_IN);
      const valueArg = call.argv[call.argv.indexOf("--value") + 1];
      expect(valueArg).toMatch(/^file:\/\//);
      const [file] = Object.keys(call.files);
      expect(valueArg).toBe(`file://${file}`);
      expect(call.files[file].content).toBe(SIGN_IN);
      expect(existsSync(file)).toBe(false);
      expect(existsSync(path.dirname(file))).toBe(false);
      expect(leftoverSecretFolders()).toEqual(before);
    });

    test.skipIf(process.platform === "win32")("the file is private to the user while it exists", () => {
      store().put({ name: at("N8N_ENCRYPTION_KEY"), value: SIGN_IN, type: "SecureString", overwrite: false });

      const [call] = aws.calls();
      const [file] = Object.keys(call.files);
      expect(call.files[file].mode).toBe(0o600);
      expect(call.files[file].dirMode).toBe(0o700);
    });

    test("the file lives in the system's temp folder and not in the project", () => {
      store().put({ name: at("N8N_ENCRYPTION_KEY"), value: SIGN_IN, type: "SecureString", overwrite: false });
      const [file] = Object.keys(aws.calls()[0].files);
      expect(path.resolve(file).startsWith(path.resolve(tmpdir()))).toBe(true);
    });

    test("creates a parameter: type, no overwrite, the Project tag, and the profile and region", () => {
      store().put({ name: at("N8N_ENCRYPTION_KEY"), value: SIGN_IN, type: "SecureString", overwrite: false });

      const { argv } = aws.calls()[0];
      expect(argv.slice(0, 2)).toEqual(["ssm", "put-parameter"]);
      expect(argv[argv.indexOf("--name") + 1]).toBe(at("N8N_ENCRYPTION_KEY"));
      expect(argv[argv.indexOf("--type") + 1]).toBe("SecureString");
      expect(argv).toContain("--no-overwrite");
      expect(argv).not.toContain("--overwrite");
      expect(argv[argv.indexOf("--tags") + 1]).toBe("Key=Project,Value=lendloop");
      expect(argv[argv.indexOf("--profile") + 1]).toBe("test-profile");
      expect(argv[argv.indexOf("--region") + 1]).toBe("us-east-1");
      expect(aws.store()[at("N8N_ENCRYPTION_KEY")]).toMatchObject({ value: SIGN_IN, type: "SecureString" });
    });

    test("replaces a parameter when told to, with no tags (AWS refuses tags on a replacement)", () => {
      aws.seed({ [at("LENDLOOP_TO_N8N_SECRET")]: { value: "old", type: "SecureString" } });

      store().put({ name: at("LENDLOOP_TO_N8N_SECRET"), value: SIGN_OUT, type: "SecureString", overwrite: true });

      const { argv } = aws.calls()[0];
      expect(argv).toContain("--overwrite");
      expect(argv).not.toContain("--no-overwrite");
      expect(argv).not.toContain("--tags");
      expect(aws.store()[at("LENDLOOP_TO_N8N_SECRET")].value).toBe(SIGN_OUT);
    });

    test("a plain setting is a String, and its value is not on the command line either", () => {
      store().put({ name: at("OPERATOR_EMAIL"), value: "operator@lendloop.test", type: "String", overwrite: false });

      const { argv } = aws.calls()[0];
      expect(JSON.stringify(argv)).not.toContain("operator@lendloop.test");
      expect(argv[argv.indexOf("--type") + 1]).toBe("String");
    });

    test("keeps the pager off", () => {
      store().put({ name: at("OPERATOR_EMAIL"), value: "x@lendloop.test", type: "String", overwrite: false });
      expect(aws.calls()[0].pager).toBe("");
    });

    test("when AWS refuses, the error holds no value and the file is gone all the same", () => {
      aws.seed({ [at("N8N_ENCRYPTION_KEY")]: { value: "old", type: "SecureString" } });
      const before = leftoverSecretFolders();
      let error;
      try {
        store().put({ name: at("N8N_ENCRYPTION_KEY"), value: SIGN_IN, type: "SecureString", overwrite: false });
      } catch (caught) {
        error = caught;
      }

      expect(error.message).toContain("ParameterAlreadyExists");
      expect(error.message).toContain("***");
      expect(error.message).not.toContain(SIGN_IN);
      const [file] = Object.keys(aws.calls()[0].files);
      expect(existsSync(file)).toBe(false);
      expect(leftoverSecretFolders()).toEqual(before);
    });

    test("hides every secret it was told to hide, not only the one it is writing", () => {
      process.env.FAKE_AWS_FAIL = "put";
      let error;
      try {
        store({ secrets: [SIGN_OUT] }).put({ name: at("OPERATOR_EMAIL"), value: SIGN_IN, type: "String", overwrite: false });
      } catch (caught) {
        error = caught;
      }
      expect(error.message).toContain("AccessDenied");
      expect(error.message).not.toContain(SIGN_IN);
      expect(error.message).not.toContain(SIGN_OUT);
    });

    test("a value file that cannot be removed is a warning naming the folder, and the put still counts as done", () => {
      const before = leftoverSecretFolders();
      const warnings = [];
      const remove = () => {
        throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
      };

      store({ remove, warn: (line) => warnings.push(line) }).put({
        name: at("N8N_ENCRYPTION_KEY"),
        value: SIGN_IN,
        type: "SecureString",
        overwrite: false,
      });

      expect(aws.store()[at("N8N_ENCRYPTION_KEY")].value).toBe(SIGN_IN);
      const left = leftoverSecretFolders().filter((name) => !before.includes(name));
      expect(left).toHaveLength(1);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain(left[0]);
      expect(warnings[0]).not.toContain(SIGN_IN);
      expect(warnings[0]).not.toContain(at("N8N_ENCRYPTION_KEY") + SIGN_IN);
      for (const name of left) rmSync(path.join(tmpdir(), name), { recursive: true, force: true });
    });

    test("a failed command line still reports its own failure when the folder cannot be removed either", () => {
      process.env.FAKE_AWS_FAIL = "put";
      const before = leftoverSecretFolders();
      const warnings = [];
      let error;
      try {
        store({
          remove: () => {
            throw new Error("EBUSY: resource busy or locked");
          },
          warn: (line) => warnings.push(line),
        }).put({ name: at("OPERATOR_EMAIL"), value: SIGN_IN, type: "String", overwrite: false });
      } catch (caught) {
        error = caught;
      }

      expect(error.message).toContain("AccessDenied");
      expect(error.message).not.toContain("EBUSY");
      expect(error.message).not.toContain(SIGN_IN);
      expect(warnings).toHaveLength(1);
      for (const name of leftoverSecretFolders().filter((one) => !before.includes(one))) {
        rmSync(path.join(tmpdir(), name), { recursive: true, force: true });
      }
    });

    test("says so when the AWS command line is not there", () => {
      expect(() =>
        awsParameterStore({ profile: "p", region: "us-east-1", command: "lendloop-no-such-aws" }).put({
          name: at("A"),
          value: "v",
          type: "String",
          overwrite: false,
        }),
      ).toThrow(/could not run lendloop-no-such-aws/);
    });
  });

  describe("listNames", () => {
    test("asks for the names that begin with the path, with the profile and the region, and returns them", () => {
      aws.seed({ [at("A")]: { value: "x" }, [at("B")]: { value: "y" }, "/other/C": { value: "z" } });

      const names = store().listNames(LIVE_PATH);

      expect(names.sort()).toEqual([at("A"), at("B")]);
      const { argv } = aws.calls()[0];
      expect(argv.slice(0, 2)).toEqual(["ssm", "describe-parameters"]);
      expect(argv[argv.indexOf("--parameter-filters") + 1]).toBe(`Key=Name,Option=BeginsWith,Values=${LIVE_PATH}`);
      expect(argv[argv.indexOf("--profile") + 1]).toBe("test-profile");
      expect(argv[argv.indexOf("--region") + 1]).toBe("us-east-1");
      // Only names are asked for: no value is ever read back.
      expect(argv).not.toContain("--with-decryption");
      expect(argv.join(" ")).not.toMatch(/get-parameter/);
    });

    test("an empty store gives an empty list", () => {
      expect(store().listNames(LIVE_PATH)).toEqual([]);
    });

    test("an answer that is not a list of names is an error, not an empty list", () => {
      writeFileSync(aws.cli, "console.log(JSON.stringify({ Parameters: [] }));\n");
      expect(() => store().listNames(LIVE_PATH)).toThrow(/names/);
    });

    test("AWS failing is an error, never read as nothing being there", () => {
      process.env.FAKE_AWS_FAIL = "1";
      expect(() => store().listNames(LIVE_PATH)).toThrow(/AccessDenied/);
    });
  });
});

describe("withSecretFile", () => {
  test("gives the work a file that holds the value, and removes it afterwards, with what the work returned", () => {
    let seen;
    const result = withSecretFile(SIGN_IN, (file) => {
      seen = { file, content: readFileSync(file, "utf8") };
      return "done";
    });

    expect(result).toBe("done");
    expect(seen.content).toBe(SIGN_IN);
    expect(existsSync(seen.file)).toBe(false);
    expect(existsSync(path.dirname(seen.file))).toBe(false);
  });

  test("removes it when the work throws, and passes the error on", () => {
    let file;
    expect(() =>
      withSecretFile(SIGN_IN, (made) => {
        file = made;
        throw new Error("the command failed");
      }),
    ).toThrow("the command failed");
    expect(existsSync(file)).toBe(false);
    expect(existsSync(path.dirname(file))).toBe(false);
  });

  test("a folder that cannot be removed is a warning that names it and never the value, and the work's result stands", () => {
    const warnings = [];
    let folder;
    const result = withSecretFile(
      SIGN_IN,
      (file) => {
        folder = path.dirname(file);
        return "done";
      },
      {
        remove: () => {
          throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });
        },
        warn: (line) => warnings.push(line),
      },
    );

    expect(result).toBe("done");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(folder);
    expect(warnings[0]).not.toContain(SIGN_IN);
    rmSync(folder, { recursive: true, force: true });
  });

  test("the error of the work comes through when the folder cannot be removed either, with the warning beside it", () => {
    const warnings = [];
    let folder;
    expect(() =>
      withSecretFile(
        SIGN_IN,
        (file) => {
          folder = path.dirname(file);
          throw new Error("the command failed");
        },
        {
          remove: () => {
            throw new Error("EBUSY");
          },
          warn: (line) => warnings.push(line),
        },
      ),
    ).toThrow("the command failed");
    expect(warnings).toHaveLength(1);
    rmSync(folder, { recursive: true, force: true });
  });

  test("a folder that stays is tried again as the program ends", () => {
    const script =
      `import { existsSync } from "node:fs";\n` +
      `import { withSecretFile } from ${JSON.stringify(pathToFileURL(SCRIPT).href)};\n` +
      `let folder;\n` +
      `withSecretFile("v", (file) => { folder = file; }, { remove: () => { throw new Error("busy"); }, warn: () => {} });\n` +
      `console.log(folder);\n` +
      `console.log(existsSync(folder) ? "still there" : "gone");`;

    const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8" });

    expect(result.status).toBe(0);
    const [file, state] = result.stdout.trim().split("\n");
    expect(state).toBe("still there");
    expect(existsSync(file)).toBe(false);
    expect(existsSync(path.dirname(file))).toBe(false);
  });

  describe("removeSecretFolder", () => {
    test("asks to try again: five times, with a pause, which is what a scanner or an indexer holding the file needs", () => {
      const calls = [];
      removeSecretFolder("some-folder", (...args) => calls.push(args));
      expect(calls).toEqual([["some-folder", { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }]]);
    });

    test("removes a real folder", () => {
      const folder = mkdtempSync(path.join(tmpdir(), "lendloop-remove-"));
      writeFileSync(path.join(folder, "value"), "x");
      removeSecretFolder(folder);
      expect(existsSync(folder)).toBe(false);
    });
  });

  test("writes the value as it is, with no line end added", () => {
    withSecretFile("abc", (file) => {
      expect(readFileSync(file)).toEqual(Buffer.from("abc"));
    });
  });

  test("removes the file even when the program exits while it exists", () => {
    const script =
      `import { withSecretFile } from ${JSON.stringify(pathToFileURL(SCRIPT).href)};\n` +
      `withSecretFile("v", (file) => { console.log(file); process.exit(3); });`;

    const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8" });

    expect(result.status).toBe(3);
    const file = result.stdout.trim();
    expect(path.basename(path.dirname(file))).toMatch(/^lendloop-ssm-/);
    expect(existsSync(file)).toBe(false);
    expect(existsSync(path.dirname(file))).toBe(false);
  });
});

describe("liveSecretsCommand, with stand-ins for the AWS and Convex command lines", () => {
  let dir;
  let aws;
  let convex;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "lendloop-live-"));
    aws = fakeAwsCli(dir);
    convex = fakeConvexRecorder(dir);
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    delete process.env.FAKE_AWS_FAIL;
  });

  // The eight parameters are there already, as a first run leaves them (each value is "old-" and its name).
  const seedAll = () =>
    aws.seed(
      Object.fromEntries(
        LIVE_ALL.map((name) => [
          at(name),
          { value: `old-${name}`, type: LIVE_SECRET_NAMES.includes(name) ? "SecureString" : "String" },
        ]),
      ),
    );

  const deps = (lines, { convexCli = convex.cli } = {}) => ({
    makeSsm: ({ profile, region }, hidden) =>
      awsParameterStore({ profile, region, command: process.execPath, commandArgs: [aws.cli], secrets: hidden }),
    makeConvexSetter: (hidden) => convexVariableSetter(hidden, convexCli, { prod: true }),
    log: (line) => lines.push(line),
  });

  test("a first run: eight parameters, two Convex variables, and no secret in any argument, any output or any file left behind", () => {
    const lines = [];
    const before = leftoverSecretFolders();

    liveSecretsCommand(flagList(), deps(lines));

    const stored = aws.store();
    expect(Object.keys(stored).sort()).toEqual(LIVE_ALL.map(at).sort());
    const secrets = LIVE_SECRET_NAMES.map((name) => stored[at(name)].value);
    for (const secret of secrets) expect(secret).toMatch(/^[0-9a-f]{64}$/);
    for (const name of LIVE_SECRET_NAMES) expect(stored[at(name)].type).toBe("SecureString");
    for (const name of LIVE_SETTING_NAMES) expect(stored[at(name)].type).toBe("String");

    const awsCalls = aws.calls();
    const convexCalls = convex.calls();
    // No secret, and not a setting either, on any command line.
    const everyValue = [...secrets, LIVE_SETTINGS.operatorEmail, LIVE_SETTINGS.emailFrom, LIVE_SETTINGS.convexSiteUrl];
    for (const { argv } of [...awsCalls, ...convexCalls]) {
      for (const value of everyValue) expect(argv.join(" ")).not.toContain(value);
    }
    // Every value reached AWS in a file that is gone now.
    for (const call of awsCalls.filter(({ argv }) => argv[1] === "put-parameter")) {
      expect(Object.keys(call.files)).toHaveLength(1);
      for (const file of Object.keys(call.files)) expect(existsSync(file)).toBe(false);
    }
    expect(leftoverSecretFolders()).toEqual(before);
    // Convex: the production deployment, the value on stdin, the same two values as in Parameter Store.
    expect(convexCalls.map(({ argv }) => argv)).toEqual([
      ["env", "set", "--prod", "N8N_TO_LENDLOOP_SECRET"],
      ["env", "set", "--prod", "LENDLOOP_TO_N8N_SECRET"],
    ]);
    expect(convexCalls[0].stdin).toBe(stored[at("N8N_TO_LENDLOOP_SECRET")].value);
    expect(convexCalls[1].stdin).toBe(stored[at("LENDLOOP_TO_N8N_SECRET")].value);
    // What it said.
    const said = lines.join("\n");
    for (const value of everyValue) expect(said).not.toContain(value);
    expect(said).not.toMatch(/[0-9a-f]{32}/);
    for (const name of LIVE_ALL) expect(said).toContain(name);
  });

  // The hint for changing a plain setting names a path that starts with a slash, which Git Bash rewrites into a
  // Windows path before the AWS command sees it.
  test("its hint for changing a plain setting warns that Git Bash rewrites the parameter path", () => {
    const lines = [];
    liveSecretsCommand(flagList(), deps(lines));
    const hint = lines.find((line) => line.includes("put-parameter --overwrite"));
    expect(hint).toBeDefined();
    expect(hint).toContain("MSYS_NO_PATHCONV=1");
    expect(hint).toContain("PowerShell");
  });

  test("a second run changes nothing: every parameter stays as it was, nothing is put and Convex is not called", () => {
    seedAll();
    const first = aws.store();

    expect(() => liveSecretsCommand(flagList(), deps([]))).toThrow(/already/);

    expect(aws.store()).toEqual(first);
    expect(aws.calls().filter(({ argv }) => argv[1] === "put-parameter")).toEqual([]);
    expect(convex.calls()).toEqual([]);
  });

  test("--rotate-signing: new values for the two signing secrets only, here and on Convex, none on a command line", () => {
    seedAll();
    const first = aws.store();
    const lines = [];

    liveSecretsCommand(["--profile", "test-profile", "--region", "us-east-1", "--rotate-signing"], deps(lines));

    const second = aws.store();
    for (const name of LIVE_ALL.filter((one) => !SIGNING_NAMES.includes(one))) {
      expect(second[at(name)]).toEqual(first[at(name)]);
    }
    for (const name of SIGNING_NAMES) {
      expect(second[at(name)].value).not.toBe(first[at(name)].value);
      expect(second[at(name)].value).toMatch(/^[0-9a-f]{64}$/);
    }
    const sets = convex.calls();
    expect(sets.map(({ argv }) => argv)).toEqual([
      ["env", "set", "--prod", "N8N_TO_LENDLOOP_SECRET"],
      ["env", "set", "--prod", "LENDLOOP_TO_N8N_SECRET"],
    ]);
    expect(sets[0].stdin).toBe(second[at("N8N_TO_LENDLOOP_SECRET")].value);
    expect(sets[1].stdin).toBe(second[at("LENDLOOP_TO_N8N_SECRET")].value);
    for (const { argv } of [...aws.calls(), ...convex.calls()]) {
      for (const name of SIGNING_NAMES) expect(argv.join(" ")).not.toContain(second[at(name)].value);
    }
    expect(lines.join("\n")).not.toContain(second[at("N8N_TO_LENDLOOP_SECRET")].value);
    // Only the two signing parameters were written: nothing else was put.
    expect(aws.calls().filter(({ argv }) => argv[1] === "put-parameter")).toHaveLength(2);
  });

  test("when the Convex command line fails, the message shows what it said with the secret hidden", () => {
    seedAll();
    const failing = fakeConvexRecorder(dir, { failOn: "N8N_TO_LENDLOOP_SECRET" });
    let error;
    try {
      liveSecretsCommand(["--profile", "test-profile", "--region", "us-east-1", "--rotate-signing"], deps([], { convexCli: failing.cli }));
    } catch (caught) {
      error = caught;
    }

    const secret = aws.store()[at("N8N_TO_LENDLOOP_SECRET")].value;
    expect(secret).toMatch(/^[0-9a-f]{64}$/);
    expect(error.message).toContain("rejected ***");
    expect(error.message).not.toContain(secret);
    expect(error.message).toMatch(/Parameter Store is written/i);
    expect(error.message).toMatch(/--rotate-signing again/);
  });

  test("when AWS fails on a put, the message holds no value, the file is gone, and Convex is never called", () => {
    process.env.FAKE_AWS_FAIL = "put";
    const before = leftoverSecretFolders();
    let error;
    try {
      liveSecretsCommand(flagList(), deps([]));
    } catch (caught) {
      error = caught;
    }

    expect(error.message).toMatch(/AccessDenied/);
    expect(error.message).not.toMatch(/[0-9a-f]{32}/);
    expect(convex.calls()).toEqual([]);
    expect(leftoverSecretFolders()).toEqual(before);
  });

  test("when AWS fails on the first question, nothing is written and nothing is read as empty", () => {
    process.env.FAKE_AWS_FAIL = "1";
    expect(() => liveSecretsCommand(flagList(), deps([]))).toThrow(/AccessDenied/);
    expect(convex.calls()).toEqual([]);
  });
});

describe("the live-secrets command", () => {
  const run = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8" });

  test("is in the usage text", () => {
    expect(run().stderr).toMatch(/live-secrets/);
  });

  test("with no flags, names the first one missing and runs nothing", () => {
    const result = run("live-secrets");
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/missing --profile/);
    expect(result.stdout).toBe("");
  });

  test("with a bad setting, names the flag, never the value, and runs nothing", () => {
    const bad = "secret-looking-value-not-an-address";
    const result = run("live-secrets", ...flagList(withValue("--operator-email", bad)));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("--operator-email");
    expect(result.stderr).not.toContain(bad);
    expect(result.stdout).toBe("");
  });

  test("an unknown flag", () => {
    const result = run("live-secrets", ...flagList(), "--yes");
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/unknown option --yes/);
  });
});
