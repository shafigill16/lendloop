import { execFileSync } from "node:child_process";
import { createHmac } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import type { NotificationPayload, NotificationTemplate } from "../convex/lib/notify";
import { canonicalString, sign, signedHeaders, verify } from "../convex/lib/signing";
import {
  FAKE_SETTINGS,
  describeRequest,
  findNode,
  loadWorkflow,
  readWorkflow,
  runCode,
  runCrypto,
  type Json,
  type RunInput,
  type Workflow,
  type WorkflowNode,
} from "./run-code";
import vectors from "./signing-vectors.json";

// The three workflows, tried without n8n. Each Code node is run on its own the way n8n runs it, the
// Crypto node is stood in for by Node's own HMAC, and the HTTP nodes are read for the request they
// send. Signing is checked against convex/lib/signing.ts, which is what the app uses on its side, so
// a request built here has to be one the app accepts, and one the app signed has to be one n8n
// accepts. The secrets are made up and low in entropy on purpose, so no scanner takes them for real
// ones.

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const NOTIFY = "n8n/workflows/loan-notification.json";
const REMIND = "n8n/workflows/overdue-reminders.json";
const ERRORS = "n8n/workflows/error-reporter.json";

const SECRET = vectors.secret;
// The secret n8n signs with, in the tests that must tell the two directions apart.
const OUT_SECRET = "cd".repeat(32);
const SECRETS = { lendloopInSign01: SECRET, lendloopOutSig01: SECRET };
const NOW = vectors.cases[0].timestamp * 1000;
const seconds = (n: number) => n * 1000;

const LOAN_EVENT_PATH = "/webhook/lendloop-loan-event";
const RUN_REMINDERS_PATH = "/webhook/lendloop-run-reminders";

const hmacHex = (secret: string, text: string) =>
  createHmac("sha256", secret).update(text).digest("hex");

function text(value: unknown): string {
  if (typeof value !== "string") throw new Error(`expected text, got ${JSON.stringify(value)}`);
  return value;
}

// Runs a Code node for one item and gives the one item it makes.
async function run(
  file: string,
  node: string,
  item: Json,
  extra: Partial<RunInput> = {},
): Promise<Json> {
  const out = await runCode(file, node, { items: [item], ...extra });
  expect(out).toHaveLength(1);
  return out[0];
}

// ---- requests as the app would send them ---------------------------------------------------

// A request to a webhook of n8n, signed by the app's own signing code and read by the workflow's
// own nodes: Build signed string, the Crypto step, then Check signature.
async function receive(
  file: string,
  webhookPath: string,
  request: {
    body: string;
    // What the headers are; the app's headers for `signedBody` when left out.
    headers?: Record<string, string>;
    signedBody?: string;
    signedAtMs?: number;
    signedPath?: string;
  },
  nowMs: number = NOW,
) {
  const headers =
    request.headers ??
    (await signedHeaders(
      SECRET,
      { method: "POST", path: request.signedPath ?? webhookPath, body: request.signedBody ?? request.body },
      request.signedAtMs ?? nowMs,
    ));
  const signed = await run(
    file,
    "Build signed string",
    { headers, params: {}, query: {}, body: {} },
    { binary: Buffer.from(request.body, "utf8"), now: nowMs },
  );
  const withExpected = runCrypto(findNode(loadWorkflow(file), "Expected signature"), signed, SECRETS);
  const checked = await run(file, "Check signature", withExpected, { now: nowMs });
  return { headers, signed, withExpected, checked };
}

const EVENT_BODY = JSON.stringify({ eventId: "evt1", template: "loan_approved", toolName: "Drill" });

// What the app's own `verify` says about a request n8n made, from the request as the HTTP node would
// send it.
async function appVerdict(request: { method: string; url: string; headers: Record<string, string>; body?: string }, secret: string) {
  const url = new URL(request.url);
  return await verify(
    secret,
    {
      method: request.method,
      path: url.pathname + url.search,
      body: request.body ?? "",
      timestamp: request.headers["x-lendloop-timestamp"] ?? null,
      signature: request.headers["x-lendloop-signature"] ?? null,
    },
    NOW,
  );
}

// ---- payloads ------------------------------------------------------------------------------

function payload(change: Partial<NotificationPayload> = {}): NotificationPayload {
  return {
    eventId: "evt1",
    idempotencyKey: "evt1",
    template: "loan_requested",
    toolName: "Cordless drill",
    startDate: "2026-12-13",
    endDate: "2026-12-15",
    recipient: { firstName: "Ana", email: "ana@lendloop.test" },
    otherFirstName: "Ben",
    link: "http://app.lendloop.test/loans/loan1",
    ...change,
  };
}

// The same payload as it comes through Check signature and the two answers.
const verified = (p: unknown): Json => ({ valid: true, reason: null, payload: p as Json });

type ReminderJson = {
  loanId: string;
  date: string;
  toolName: string;
  endDate: string;
  daysOverdue: number;
  recipient: { firstName: string; email: string };
  ownerFirstName: string;
  link: string;
};

function reminder(change: Partial<ReminderJson> = {}): ReminderJson {
  return {
    loanId: "loan1",
    date: "2026-12-10",
    toolName: "Cordless drill",
    endDate: "2026-12-07",
    daysOverdue: 3,
    recipient: { firstName: "Ana", email: "ana@lendloop.test" },
    ownerFirstName: "Ben",
    link: "http://app.lendloop.test/loans/loan1",
    ...change,
  };
}

const ALL_TEMPLATES: NotificationTemplate[] = [
  "loan_requested",
  "loan_approved",
  "loan_declined",
  "request_cancelled",
  "booking_cancelled",
  "booking_called_off",
  "loan_returned",
  "request_closed_listing_removed",
  "listing_taken_down",
];

// The texts the app is sent that came from n8n or Resend, and what comes of them: a mail address is
// masked, the text is trimmed and cut to 500 characters. Used by the tests of both places.
function scrubCases(): Array<[string, string]> {
  return [
    ["plain text stays as it is", "plain text stays as it is"],
    ["  padded by spaces\n", "padded by spaces"],
    ["", ""],
    ["   ", ""],
    ["Resend refused ana@lendloop.test: no", "Resend refused [email]: no"],
    ['to: ["ana@lendloop.test","ben.k+tag@mail.lendloop.test"]', 'to: ["[email]","[email]"]'],
    ["Ana Smith <ana.smith@lendloop.test> wrote", "Ana Smith <[email]> wrote"],
    ["(ana@lendloop.test)", "([email])"],
    ["twice ana@lendloop.test and ana@lendloop.test", "twice [email] and [email]"],
    ["José <josé@lendloop.test>", "José <[email]>"],
    ["x".repeat(600), "x".repeat(500)],
    // The address is masked before the text is cut, so no part of one is left at the cut.
    [`${"x".repeat(495)} ana@lendloop.test`, `${"x".repeat(495)} [ema`],
  ];
}

// ============================================================================================
// The files
// ============================================================================================

const EXPECTED_NODES: Record<string, { id: string; name: string; nodes: string[] }> = {
  [NOTIFY]: {
    id: "lendloopNotify01",
    name: "LendLoop · Loan notification",
    nodes: [
      "Loan event webhook",
      "Build signed string",
      "Expected signature",
      "Check signature",
      "Signature valid?",
      "Respond 401",
      "Respond 202",
      "Compose email",
      "Send email",
      "Result sent",
      "Result failed",
      "Build result request",
      "Sign result request",
      "Report result",
    ],
  },
  [REMIND]: {
    id: "lendloopRemind01",
    name: "LendLoop · Overdue reminders",
    nodes: [
      "Every day at 08:00 UTC",
      "Run reminders webhook",
      "Build signed string",
      "Expected signature",
      "Check signature",
      "Signature valid?",
      "Respond 401",
      "Respond 202",
      "Build overdue request",
      "Sign overdue request",
      "Fetch overdue",
      "Split Out",
      "Compose reminder",
      "Send reminder",
      "Result sent",
      "Result failed",
      "Build result request",
      "Sign result request",
      "Report result",
    ],
  },
  [ERRORS]: {
    id: "lendloopErrors01",
    name: "LendLoop · Error reporter",
    nodes: [
      "Error Trigger",
      "Build failure report",
      "Sign failure report",
      "Report failure",
      "Email operator",
    ],
  },
};

describe("the workflow files", () => {
  test.each(Object.entries(EXPECTED_NODES))("%s has its id, its name and exactly its nodes", (file, expected) => {
    const workflow = readWorkflow(file);
    expect(workflow.id).toBe(expected.id);
    expect(workflow.name).toBe(expected.name);
    expect(workflow.nodes.map((node) => node.name).sort()).toEqual([...expected.nodes].sort());
    expect(new Set(workflow.nodes.map((node) => node.id)).size).toBe(workflow.nodes.length);
  });

  test("the two workflows that send things report a failed run to the error workflow, which has none of its own", () => {
    expect(readWorkflow(NOTIFY).settings?.errorWorkflow).toBe("lendloopErrors01");
    expect(readWorkflow(REMIND).settings?.errorWorkflow).toBe("lendloopErrors01");
    expect(readWorkflow(ERRORS).settings).not.toHaveProperty("errorWorkflow");
  });

  test("all three run on UTC, so the 08:00 of the reminders is the same wherever n8n is", () => {
    for (const file of [NOTIFY, REMIND, ERRORS]) {
      expect(readWorkflow(file).settings?.timezone).toBe("UTC");
    }
  });

  test("the export check in scripts/ passes on all three", () => {
    const output = execFileSync(process.execPath, ["scripts/check-n8n-exports.mjs"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    expect(output.trim()).toBe("3 workflows checked");
  });

  test("they hold no pinned data, and nothing of the instance they were exported from", () => {
    for (const file of [NOTIFY, REMIND, ERRORS]) {
      const workflow = readWorkflow(file);
      expect(workflow.pinData ?? {}).toEqual({});
      expect(JSON.stringify(workflow)).not.toMatch(/instanceId/);
    }
  });

  test("every node is reached from a trigger, and every connection goes to a node that exists", () => {
    for (const file of [NOTIFY, REMIND, ERRORS]) {
      const workflow = readWorkflow(file);
      const names = new Set(workflow.nodes.map((node) => node.name));
      const reached = new Set(
        workflow.nodes.filter((node) => /(webhook|scheduleTrigger|errorTrigger)$/.test(node.type)).map((node) => node.name),
      );
      let grew = true;
      while (grew) {
        grew = false;
        for (const from of [...reached]) {
          for (const output of workflow.connections[from]?.main ?? []) {
            for (const { node } of output) {
              expect(names.has(node)).toBe(true);
              if (!reached.has(node)) {
                reached.add(node);
                grew = true;
              }
            }
          }
        }
      }
      expect([...names].filter((name) => !reached.has(name))).toEqual([]);
      for (const from of Object.keys(workflow.connections)) expect(names.has(from)).toBe(true);
    }
  });

  test("the settings that differ between machines are placeholders, and sit only where the import can fill them in safely", () => {
    for (const file of [NOTIFY, REMIND, ERRORS]) {
      const workflow = readWorkflow(file);
      for (const node of workflow.nodes) {
        const visit = (value: unknown, where: string) => {
          if (typeof value === "string") {
            if (!/__[A-Z][A-Z0-9_]*__/.test(value)) return;
            // In an expression the filled-in value would sit inside a string literal that is escaped for JSON
            // and not for JavaScript.
            expect(value.startsWith("="), `${node.name} ${where} is an expression`).toBe(false);
            if (node.type === "n8n-nodes-base.code") {
              // In code, the value is only ever the whole of a double-quoted string.
              const outside = value.replace(/"__[A-Z][A-Z0-9_]*__"/g, "");
              expect(outside, `${node.name} ${where}`).not.toMatch(/__[A-Z][A-Z0-9_]*__/);
            }
          } else if (Array.isArray(value)) {
            value.forEach((item, i) => visit(item, `${where}[${i}]`));
          } else if (typeof value === "object" && value !== null) {
            for (const [key, item] of Object.entries(value)) visit(item, `${where}.${key}`);
          }
        };
        visit(node.parameters, "parameters");
      }
    }
    // And when the three are filled in, what is left is still a workflow.
    for (const file of [NOTIFY, REMIND, ERRORS]) {
      expect(JSON.stringify(loadWorkflow(file))).not.toMatch(/__[A-Z][A-Z0-9_]*__/);
    }
  });

  test("no expression has }} inside it, which n8n's own reader could take for its end", () => {
    for (const file of [NOTIFY, REMIND, ERRORS]) {
      for (const node of readWorkflow(file).nodes) {
        const visit = (value: unknown) => {
          if (typeof value === "string" && value.startsWith("=")) {
            const rest = value.replace(/\{\{[\s\S]*?\}\}/g, "");
            expect(rest, `${node.name}: ${value}`).not.toMatch(/[{}]{2}/);
          } else if (Array.isArray(value)) {
            value.forEach(visit);
          } else if (typeof value === "object" && value !== null) {
            Object.values(value).forEach(visit);
          }
        };
        visit(node.parameters);
      }
    }
  });
});

// ============================================================================================
// What a request to a webhook has to be
// ============================================================================================

describe.each([
  ["loan events", NOTIFY, LOAN_EVENT_PATH, "lendloop-loan-event", "Loan event webhook"],
  ["run reminders", REMIND, RUN_REMINDERS_PATH, "lendloop-run-reminders", "Run reminders webhook"],
])("the webhook for %s", (_name, file, webhookPath, slug, webhookName) => {
  const other = webhookPath === LOAN_EVENT_PATH ? RUN_REMINDERS_PATH : LOAN_EVENT_PATH;

  test("is a POST webhook that keeps the body as sent and answers from a Respond node", () => {
    const node = findNode(readWorkflow(file), webhookName);
    expect(node.type).toBe("n8n-nodes-base.webhook");
    expect(node.parameters).toMatchObject({
      httpMethod: "POST",
      path: slug,
      responseMode: "responseNode",
      options: { rawBody: true },
    });
    // Without its own id n8n files the webhook under the workflow's id and the node's name.
    expect(node.webhookId).toMatch(/^[0-9a-f-]{36}$/);
  });

  test("answers 401 {error: unauthorized} to a request that fails, and 202 {accepted: true} to one that passes", () => {
    const workflow = readWorkflow(file);
    const answer = (name: string) => {
      const node = findNode(workflow, name);
      expect(node.type).toBe("n8n-nodes-base.respondToWebhook");
      expect(node.parameters.respondWith).toBe("json");
      return {
        code: (node.parameters.options as { responseCode: number }).responseCode,
        body: JSON.parse(text(node.parameters.responseBody)),
      };
    };
    expect(answer("Respond 401")).toEqual({ code: 401, body: { error: "unauthorized" } });
    expect(answer("Respond 202")).toEqual({ code: 202, body: { accepted: true } });
  });

  test("sends a request on only when the check says valid, and the false branch is the 401", () => {
    const workflow = readWorkflow(file);
    const condition = findNode(workflow, "Signature valid?");
    expect(condition.type).toBe("n8n-nodes-base.if");
    const rule = (condition.parameters.conditions as { conditions: Array<Record<string, unknown>> }).conditions;
    expect(rule).toHaveLength(1);
    expect(rule[0]).toMatchObject({
      leftValue: "={{ $json.valid }}",
      operator: { type: "boolean", operation: "true" },
    });
    // Output 0 of an IF node is "true" and output 1 is "false".
    expect(workflow.connections["Signature valid?"].main.map((to) => to.map((c) => c.node))).toEqual([
      ["Respond 202"],
      ["Respond 401"],
    ]);
  });

  test("Build signed string rebuilds the text the app signs, from the headers, this webhook's path and the body bytes", async () => {
    const [post] = vectors.cases;
    const body = post.body;
    const headers = { "x-lendloop-timestamp": String(post.timestamp), "x-lendloop-signature": post.signature };
    const signed = await run(
      file,
      "Build signed string",
      { headers, params: {}, query: {}, body: {} },
      { binary: Buffer.from(body, "utf8"), now: NOW },
    );
    expect(signed).toEqual({
      timestamp: "1796860800",
      signature: post.signature,
      body,
      canonical: canonicalString({ method: "POST", path: webhookPath, body, timestamp: post.timestamp }),
    });
    expect(signed.canonical).toBe(`1796860800\nPOST\n${webhookPath}\n${body}`);
  });

  test("Build signed string reads the body as UTF-8, so the HMAC of its text is the app's signature", async () => {
    const utf8 = vectors.cases[2];
    expect(Buffer.byteLength(utf8.body, "utf8")).toBeGreaterThan(utf8.body.length);
    const { signed } = await receive(
      file,
      webhookPath,
      { body: utf8.body, signedAtMs: utf8.timestamp * 1000 },
      utf8.timestamp * 1000,
    );
    const theirs = await sign(SECRET, {
      method: "POST",
      path: webhookPath,
      body: utf8.body,
      timestamp: utf8.timestamp,
    });
    expect(`v1=${hmacHex(SECRET, text(signed.canonical))}`).toBe(theirs);
  });

  test("Build signed string takes a request without a body as an empty one, and a header that is not there as null", async () => {
    const empty = await run(file, "Build signed string", { headers: { "x-lendloop-timestamp": "1796860800" } }, { now: NOW });
    expect(empty).toEqual({
      timestamp: "1796860800",
      signature: null,
      body: "",
      canonical: `1796860800\nPOST\n${webhookPath}\n`,
    });
    const bare = await run(file, "Build signed string", { headers: {} }, { binary: Buffer.from("{}"), now: NOW });
    expect(bare).toMatchObject({ timestamp: null, signature: null, body: "{}", canonical: `\nPOST\n${webhookPath}\n{}` });
    // A header that is there and empty is not missing.
    const blank = await run(file, "Build signed string", { headers: { "x-lendloop-signature": "" } }, { now: NOW });
    expect(blank).toMatchObject({ timestamp: null, signature: "" });
  });

  test("the Crypto step makes the HMAC of the signed text with SHA-256 in hex, with the inbound credential", () => {
    const node = findNode(readWorkflow(file), "Expected signature");
    expect(node.type).toBe("n8n-nodes-base.crypto");
    expect(node.parameters).toMatchObject({
      action: "hmac",
      type: "SHA256",
      encoding: "hex",
      dataPropertyName: "expected",
      value: "={{ $json.canonical }}",
    });
    expect(node.credentials).toEqual({ crypto: { id: "lendloopInSign01", name: "LendLoop inbound signing" } });
    // It is the app's key, which is the secret's own text, so the vector's signature comes out.
    const [post] = vectors.cases;
    const out = runCrypto(
      node,
      { canonical: canonicalString({ method: "POST", path: post.path, body: post.body, timestamp: post.timestamp }) },
      SECRETS,
    );
    expect(`v1=${text(out.expected)}`).toBe(post.signature);
  });

  test("accepts a request the app signed, and hands on its body parsed", async () => {
    const { checked } = await receive(file, webhookPath, { body: EVENT_BODY });
    expect(checked).toEqual({ valid: true, reason: null, payload: JSON.parse(EVENT_BODY) });
  });

  test("accepts a request 300 seconds old or 300 seconds ahead, and refuses one a second further", async () => {
    for (const offset of [-300, 300]) {
      const { checked } = await receive(file, webhookPath, { body: EVENT_BODY, signedAtMs: NOW + seconds(offset) });
      expect(checked.valid, `${offset} s`).toBe(true);
    }
    for (const offset of [-301, 301]) {
      const { checked } = await receive(file, webhookPath, { body: EVENT_BODY, signedAtMs: NOW + seconds(offset) });
      expect(checked, `${offset} s`).toEqual({ valid: false, reason: "stale", payload: null });
    }
  });

  test("refuses a body that was changed after it was signed", async () => {
    const { checked } = await receive(file, webhookPath, {
      body: EVENT_BODY.replace("Drill", "Saw"),
      signedBody: EVENT_BODY,
    });
    expect(checked).toEqual({ valid: false, reason: "mismatch", payload: null });
  });

  test("refuses a call signed for the other webhook, so a recorded one cannot be replayed on this one", async () => {
    const { checked } = await receive(file, webhookPath, { body: EVENT_BODY, signedPath: other });
    expect(checked).toEqual({ valid: false, reason: "mismatch", payload: null });
  });

  test("refuses a request signed with some other secret", async () => {
    const headers = await signedHeaders("cd".repeat(32), { method: "POST", path: webhookPath, body: EVENT_BODY }, NOW);
    const { checked } = await receive(file, webhookPath, { body: EVENT_BODY, headers });
    expect(checked).toEqual({ valid: false, reason: "mismatch", payload: null });
  });

  test("refuses a request whose headers are not there, or not the right shape, giving the reason the app gives", async () => {
    const good = await signedHeaders(SECRET, { method: "POST", path: webhookPath, body: EVENT_BODY }, NOW);
    const hex = good["x-lendloop-signature"].slice(3);
    const timestamp = good["x-lendloop-timestamp"];
    const cases: Array<[string, Record<string, string>, string]> = [
      ["no headers", {}, "missing"],
      ["no signature", { "x-lendloop-timestamp": timestamp }, "missing"],
      ["no timestamp", { "x-lendloop-signature": good["x-lendloop-signature"] }, "missing"],
      ["an empty signature", { ...good, "x-lendloop-signature": "" }, "malformed"],
      ["an empty timestamp", { ...good, "x-lendloop-timestamp": "" }, "malformed"],
      ["v2 in front of the signature", { ...good, "x-lendloop-signature": `v2=${hex}` }, "malformed"],
      ["no v1 in front", { ...good, "x-lendloop-signature": hex }, "malformed"],
      ["a signature a digit short", { ...good, "x-lendloop-signature": `v1=${hex.slice(1)}` }, "malformed"],
      ["a signature a digit long", { ...good, "x-lendloop-signature": `v1=${hex}0` }, "malformed"],
      ["a signature in capitals", { ...good, "x-lendloop-signature": `v1=${hex.toUpperCase()}` }, "malformed"],
      ["a signature that is not hex", { ...good, "x-lendloop-signature": `v1=${"g".repeat(64)}` }, "malformed"],
      ["a timestamp with a zero in front", { ...good, "x-lendloop-timestamp": `0${timestamp}` }, "malformed"],
      ["a timestamp with a fraction", { ...good, "x-lendloop-timestamp": `${timestamp}.5` }, "malformed"],
      ["a timestamp with a space", { ...good, "x-lendloop-timestamp": ` ${timestamp}` }, "malformed"],
      ["a timestamp that is not a number", { ...good, "x-lendloop-timestamp": "yesterday" }, "malformed"],
      ["a negative timestamp", { ...good, "x-lendloop-timestamp": "-5" }, "malformed"],
    ];
    for (const [name, headers, reason] of cases) {
      const { checked } = await receive(file, webhookPath, { body: EVENT_BODY, headers });
      expect(checked, name).toEqual({ valid: false, reason, payload: null });
      // The app, given the same headers, says the same.
      const theirs = await verify(
        SECRET,
        {
          method: "POST",
          path: webhookPath,
          body: EVENT_BODY,
          timestamp: headers["x-lendloop-timestamp"] ?? null,
          signature: headers["x-lendloop-signature"] ?? null,
        },
        NOW,
      );
      expect(theirs, name).toEqual({ ok: false, reason });
    }
  });

  test("a signature of the wrong length is refused, and never makes the comparison throw", async () => {
    const [post] = vectors.cases;
    const base = {
      timestamp: String(post.timestamp),
      body: "{}",
      canonical: "x",
    };
    const sixtyFour = "a".repeat(64);
    const shapes: Array<[string, Json]> = [
      ["a short expected value", { ...base, signature: `v1=${sixtyFour}`, expected: "abcd" }],
      ["no expected value", { ...base, signature: `v1=${sixtyFour}` }],
      ["an expected value that is not text", { ...base, signature: `v1=${sixtyFour}`, expected: 7 }],
      ["an expected value that is not hex", { ...base, signature: `v1=${sixtyFour}`, expected: "z".repeat(64) }],
      ["an expected value of another length", { ...base, signature: `v1=${sixtyFour}`, expected: "ab".repeat(33) }],
    ];
    for (const [name, item] of shapes) {
      expect(await run(file, "Check signature", item, { now: NOW }), name).toEqual({
        valid: false,
        reason: "mismatch",
        payload: null,
      });
    }
    // Wrong length on the signature itself stops one step sooner.
    expect(
      await run(file, "Check signature", { ...base, signature: "v1=abcd", expected: sixtyFour }, { now: NOW }),
    ).toEqual({ valid: false, reason: "malformed", payload: null });
  });

  test("reads the body only once the signature is good", async () => {
    // Not JSON, wrongly signed: the signature is what is wrong, and nothing was parsed to find out.
    const wrong = await receive(file, webhookPath, { body: "not json", signedBody: "other" });
    expect(wrong.checked).toEqual({ valid: false, reason: "mismatch", payload: null });
    // Not JSON, rightly signed: refused, for the body this time.
    for (const body of ["not json", "", "[1,2]", "null", "7", '"text"']) {
      const { checked } = await receive(file, webhookPath, { body });
      expect(checked, body).toEqual({ valid: false, reason: "bad_body", payload: null });
    }
  });

  test("Check signature uses crypto.timingSafeEqual, and Date.now() for the clock, and nothing else from outside", () => {
    const code = text(findNode(readWorkflow(file), "Check signature").parameters.jsCode);
    expect(code).toContain('require("crypto")');
    expect(code).toMatch(/crypto\.timingSafeEqual\(/);
    // Nothing that stops at the first byte that differs.
    expect(code).not.toMatch(/\.equals\(|Buffer\.compare|\.compare\(/);
    expect(code).not.toMatch(/\b(process|fetch|XMLHttpRequest)\b|\$env|import\(/);
    expect(code.match(/require\(/g)).toHaveLength(1);
  });
});

// ============================================================================================
// The notification: the email
// ============================================================================================

// What each of the nine emails says, for payload() with its dates: the subject, and the sentences
// that stand between the greeting and the link.
const NINE: Array<{ template: NotificationTemplate; subject: string; sentence: string; change?: Partial<NotificationPayload> }> = [
  {
    template: "loan_requested",
    subject: "Ben asked to borrow your Cordless drill",
    sentence:
      "Ben would like to borrow your Cordless drill from 13 Dec 2026 to 15 Dec 2026. You can approve or decline the request here:",
  },
  {
    template: "loan_approved",
    subject: "Your request for Cordless drill was approved",
    sentence:
      "Good news: your request to borrow Cordless drill from 13 Dec 2026 to 15 Dec 2026 was approved. The details are here:",
  },
  {
    template: "loan_declined",
    subject: "Your request for Cordless drill was declined",
    sentence:
      "Your request to borrow Cordless drill from 13 Dec 2026 to 15 Dec 2026 was declined. The details are here:",
  },
  {
    template: "request_cancelled",
    subject: "Ben withdrew their request for your Cordless drill",
    sentence:
      "Ben withdrew their request to borrow your Cordless drill (13 Dec 2026 to 15 Dec 2026). The details are here:",
  },
  {
    template: "booking_cancelled",
    subject: "Ben cancelled their booking of your Cordless drill",
    sentence:
      "Ben cancelled their booking of your Cordless drill (13 Dec 2026 to 15 Dec 2026). The details are here:",
  },
  {
    template: "booking_called_off",
    subject: "Ben called off your booking of Cordless drill",
    sentence:
      "Ben called off your booking of Cordless drill (13 Dec 2026 to 15 Dec 2026). The details are here:",
  },
  {
    template: "loan_returned",
    subject: "Cordless drill is marked returned",
    sentence:
      "Ben marked Cordless drill as returned (13 Dec 2026 to 15 Dec 2026). Thank you for borrowing. This is your receipt:",
  },
  {
    template: "request_closed_listing_removed",
    subject: "Cordless drill is no longer listed",
    sentence:
      "Cordless drill is no longer listed, so your request (13 Dec 2026 to 15 Dec 2026) was closed. The details are here:",
  },
  {
    template: "listing_taken_down",
    subject: "Your listing Cordless drill was taken down",
    sentence:
      "An admin took your listing Cordless drill down. Reason: Duplicate of another listing. You can see your listings here:",
    change: {
      reason: "Duplicate of another listing",
      startDate: undefined,
      endDate: undefined,
      otherFirstName: undefined,
      link: "http://app.lendloop.test/me/listings",
    },
  },
];

const compose = (p: NotificationPayload) => run(NOTIFY, "Compose email", verified(p));

describe("Compose email", () => {
  test("covers every template the app can send, and no other", () => {
    expect(NINE.map((row) => row.template).sort()).toEqual([...ALL_TEMPLATES].sort());
  });

  test.each(NINE)("$template: the subject, and a body of greeting, sentence, link on its own line and sign-off", async ({ template, subject, sentence, change }) => {
    const p = payload({ template, ...change });
    const out = await compose(p);
    expect(out.subject).toBe(subject);
    expect(out.text).toBe(`Hi Ana,\n\n${sentence}\n\n${p.link}\n\nLendLoop`);
    expect(out.from).toBe(FAKE_SETTINGS.EMAIL_FROM);
    expect(out.to).toBe("ana@lendloop.test");
    expect(out.eventId).toBe("evt1");
    expect(`${text(out.subject)}\n${text(out.text)}`).not.toMatch(/undefined|null|NaN|\[object/);
  });

  test.each(NINE)("$template: with nothing optional in the payload there is no date phrase, and still no undefined or null", async ({ template }) => {
    const p = payload({
      template,
      startDate: undefined,
      endDate: undefined,
      otherFirstName: undefined,
      reason: undefined,
    });
    const out = await compose(p);
    const body = `${text(out.subject)}\n${text(out.text)}`;
    expect(body).not.toMatch(/undefined|null|NaN|\[object|\d{4}|\(\s*to\s*\)| from  | to  /);
    expect(text(out.text)).toContain("Hi Ana,");
    expect(text(out.text)).toContain(p.link);
    expect(text(out.subject)).toContain("Cordless drill");
  });

  test("a takedown without a reason says nothing about one, and a reason that ends in a full stop does not get a second", async () => {
    const base = payload({ template: "listing_taken_down", startDate: undefined, endDate: undefined, otherFirstName: undefined });
    expect((await compose(base)).text).toContain(
      "An admin took your listing Cordless drill down. You can see your listings here:",
    );
    expect((await compose({ ...base, reason: "Not a tool." })).text).toContain("down. Reason: Not a tool. You can see");
    expect((await compose({ ...base, reason: "Not a tool?" })).text).toContain("Reason: Not a tool? You can see");
  });

  test("writes dates from YYYY-MM-DD text as they are, with no time zone to move a day", async () => {
    const out = await compose(payload({ startDate: "2027-01-03", endDate: "2027-12-31" }));
    expect(out.text).toContain("from 3 Jan 2027 to 31 Dec 2027");
    // A date that is not one is left out, not guessed at.
    const odd = await compose(payload({ startDate: "13/12/2026", endDate: "2026-13-40" }));
    expect(odd.text).not.toMatch(/\d{4}| from /);
    expect(odd.text).toContain("would like to borrow your Cordless drill. You can approve");
  });

  test("puts a name or a tool that spans lines on one line, with its spaces collapsed", async () => {
    const out = await compose(
      payload({ toolName: "  Cordless\r\n drill\t\t X  ", otherFirstName: "Ben\nSmith", recipient: { firstName: "Ana\r\n", email: " ana@lendloop.test " } }),
    );
    expect(out.subject).toBe("Ben Smith asked to borrow your Cordless drill X");
    expect(text(out.subject)).not.toMatch(/[\r\n\t]|  /);
    expect(text(out.text)).toMatch(/^Hi Ana,\n\nBen Smith would like to borrow your Cordless drill X from/);
    expect(out.to).toBe("ana@lendloop.test");
    // The body is the sentence and its own lines: no line break came from a value.
    expect(text(out.text).split("\n")).toHaveLength(7);
  });

  test("passes the idempotency key on exactly as it came, an admin's retry included", async () => {
    for (const key of ["evt1", "evt1:retry-2", "an odd  key"]) {
      expect((await compose(payload({ idempotencyKey: key }))).idempotencyKey).toBe(key);
    }
  });

  test("refuses a payload that lacks what an email needs, saying which part, and never quoting the person", async () => {
    const broken: Array<[string, unknown]> = [
      ["template", { ...payload(), template: "loan_lost" }],
      ["toolName", { ...payload(), toolName: "  " }],
      ["link", { ...payload(), link: undefined }],
      ["recipient", { ...payload(), recipient: { firstName: "Ana" } }],
      ["eventId", { ...payload(), eventId: 7 }],
      ["idempotencyKey", { ...payload(), idempotencyKey: "" }],
      ["payload", null],
    ];
    for (const [part, p] of broken) {
      const error = await compose(p as NotificationPayload).then(
        () => "did not throw",
        (e: Error) => e.message,
      );
      expect(error, part).toContain(part);
      expect(error).not.toMatch(/ana@|Ana|Cordless|loan1/);
    }
  });
});

describe("Compose reminder", () => {
  const composeReminder = (r: ReminderJson) => run(REMIND, "Compose reminder", r);

  test("writes the email, and the key that makes a repeat of it the same send", async () => {
    const out = await composeReminder(reminder());
    expect(out).toEqual({
      loanId: "loan1",
      date: "2026-12-10",
      idempotencyKey: "overdue:loan1:2026-12-10",
      from: FAKE_SETTINGS.EMAIL_FROM,
      to: "ana@lendloop.test",
      subject: "Reminder: Cordless drill was due back on 7 Dec 2026",
      text:
        "Hi Ana,\n\nYour loan of Cordless drill was due back on 7 Dec 2026 (3 days ago). Please return it to Ben, or ask them to mark it returned, here:\n\nhttp://app.lendloop.test/loans/loan1\n\nLendLoop",
    });
  });

  test("says 1 day, not 1 days, and leaves out a count it does not have", async () => {
    expect((await composeReminder(reminder({ daysOverdue: 1 }))).text).toContain("7 Dec 2026 (1 day ago).");
    const odd = await composeReminder(reminder({ daysOverdue: Number.NaN }));
    expect(odd.text).toContain("was due back on 7 Dec 2026. Please return it");
    expect(`${text(odd.subject)}${text(odd.text)}`).not.toMatch(/undefined|null|NaN/);
  });

  test("puts the names on one line", async () => {
    const out = await composeReminder(reminder({ toolName: "Cordless\r\ndrill", ownerFirstName: "Ben\n" }));
    expect(out.subject).toBe("Reminder: Cordless drill was due back on 7 Dec 2026");
    expect(text(out.subject)).not.toMatch(/[\r\n]/);
    expect(out.text).toContain("Your loan of Cordless drill was due back");
    expect(out.text).toContain("return it to Ben, or ask them");
  });

  test("a different day is a different key, and the same day the same key", async () => {
    const a = await composeReminder(reminder());
    const b = await composeReminder(reminder());
    const c = await composeReminder(reminder({ date: "2026-12-11", daysOverdue: 4 }));
    expect(a.idempotencyKey).toBe(b.idempotencyKey);
    expect(c.idempotencyKey).toBe("overdue:loan1:2026-12-11");
  });

  test("refuses a reminder that lacks what the email needs, without quoting the person", async () => {
    for (const [part, r] of [
      ["loanId", { ...reminder(), loanId: "" }],
      ["date", { ...reminder(), date: undefined }],
      ["toolName", { ...reminder(), toolName: undefined }],
      ["recipient", { ...reminder(), recipient: undefined }],
      ["link", { ...reminder(), link: "" }],
    ] as Array<[string, unknown]>) {
      const error = await composeReminder(r as ReminderJson).then(
        () => "did not throw",
        (e: Error) => e.message,
      );
      expect(error, part).toContain(part);
      expect(error).not.toMatch(/ana@|Ana|Cordless/);
    }
  });
});

// ============================================================================================
// How an email went
// ============================================================================================

// The email as Compose email and Compose reminder make it, as far as the results need it.
const COMPOSED = {
  eventId: "evt1",
  idempotencyKey: "evt1",
  from: FAKE_SETTINGS.EMAIL_FROM,
  to: "ana@lendloop.test",
  subject: "Ben asked to borrow your Cordless drill",
  text: "Hi Ana,",
};
const COMPOSED_REMINDER = {
  loanId: "loan1",
  date: "2026-12-10",
  idempotencyKey: "overdue:loan1:2026-12-10",
  from: FAKE_SETTINGS.EMAIL_FROM,
  to: "ana@lendloop.test",
  subject: "Reminder: Cordless drill was due back on 7 Dec 2026",
  text: "Hi Ana,",
};

// What the error output of an HTTP node holds when the request failed: the item that went in, with
// `error` and `details` added by n8n. This is the shape n8n 3.5.5 made on 2026-12-10, when it ran the
// workflow against api.resend.com with an empty API key and Resend answered 401. The address of the
// sender and the recipient are made-up ones, and the stack trace is cut short. `details.httpCode` is
// the status as text and `details.body` is Resend's answer, parsed.
const REAL_401 = (composed: Json): Json => ({
  ...composed,
  error: {
    message: '401 - "{\\"message\\":\\"API key is invalid\\",\\"name\\":\\"validation_error\\",\\"statusCode\\":401}"',
    name: "AxiosError",
    stack: "AxiosError: Request failed with status code 401\n    at settle (file:2530:12)",
    code: "ERR_BAD_REQUEST",
    status: 401,
  },
  details: {
    message: "Authorization failed - please check your credentials",
    description: "API key is invalid",
    httpCode: "401",
    body: { message: "API key is invalid", name: "validation_error", statusCode: 401 },
    context: { itemIndex: 0 },
  },
});

// The same failure with another answer from Resend.
const answered = (composed: Json, status: number, body: unknown): Json => {
  const base = REAL_401(composed);
  return {
    ...base,
    error: { ...(base.error as Json), status, code: status >= 500 ? "ERR_BAD_RESPONSE" : "ERR_BAD_REQUEST" },
    details: { ...(base.details as Json), httpCode: String(status), body },
  };
};

// The failure when no answer came. This is the shape n8n 3.5.5 made on 2026-12-10 when the connection
// was refused: there is an error code and no status, and `details.httpCode` holds that code as text
// where a status would be, with `details.body` null. The other two are the same with another code.
const unanswered = (composed: Json, code: string, message: string, explanation: string): Json => ({
  ...composed,
  error: { message, name: "Error", stack: `Error: ${message}`, code },
  details: { message: explanation, httpCode: code, body: null, context: { itemIndex: 0 } },
});

type Failure = { name: string; error: string; item: (composed: Json) => Json };
const FAILURES: Failure[] = [
  { name: "the real answer to an empty API key", error: "Resend 401 validation_error", item: REAL_401 },
  {
    name: "a request Resend found invalid, whose message quotes the address",
    error: "Resend 422 validation_error",
    item: (c) =>
      answered(c, 422, {
        statusCode: 422,
        name: "validation_error",
        message: "Invalid `to` field: ana@lendloop.test is not a valid address for Ben",
      }),
  },
  {
    name: "too many requests",
    error: "Resend 429 rate_limit_exceeded",
    item: (c) => answered(c, 429, { statusCode: 429, name: "rate_limit_exceeded", message: "Too many requests." }),
  },
  {
    name: "a failure on Resend's side",
    error: "Resend 500 internal_server_error",
    item: (c) => answered(c, 500, { statusCode: 500, name: "internal_server_error", message: "Something went wrong." }),
  },
  { name: "an answer that is a page and not JSON", error: "Resend 502", item: (c) => answered(c, 502, "<html>Bad gateway</html>") },
  { name: "an answer with no name", error: "Resend 403", item: (c) => answered(c, 403, { statusCode: 403, message: "Forbidden" }) },
  {
    name: "an answer whose name is not a plain name",
    error: "Resend 403",
    item: (c) => answered(c, 403, { statusCode: 403, name: "ana@lendloop.test is not allowed", message: "Forbidden" }),
  },
  {
    name: "a connection that was refused",
    error: "network error",
    item: (c) => unanswered(c, "ECONNREFUSED", "connect ECONNREFUSED 192.0.2.1:3999", "The service refused the connection - perhaps it is offline"),
  },
  {
    name: "a name that cannot be found",
    error: "network error",
    item: (c) => unanswered(c, "ENOTFOUND", "getaddrinfo ENOTFOUND api.resend.com", "The connection cannot be established"),
  },
  {
    name: "a request that ran out of time",
    error: "network error",
    item: (c) => unanswered(c, "ECONNABORTED", "timeout of 10000ms exceeded", "The connection timed out"),
  },
];

describe.each([
  ["notification", NOTIFY, "Compose email", COMPOSED, { kind: "notification", eventId: "evt1" }],
  ["reminder", REMIND, "Compose reminder", COMPOSED_REMINDER, { kind: "reminder", loanId: "loan1", date: "2026-12-10" }],
])("the result of a %s", (_name, file, composeName, composed, identity) => {
  const upstream = { [composeName]: [composed] };

  test("Result sent says which email went out, and that it did", async () => {
    // Resend's own answer is all the HTTP node hands on: its id for the email.
    const out = await run(file, "Result sent", { id: "49a3999c-0ce1-4ea6-ab68-afcd6dc2e794" }, { upstream });
    expect(out).toEqual({ ...identity, outcome: "sent" });
  });

  test.each(FAILURES)("Result failed, $name: $error", async ({ item, error }) => {
    const out = await run(file, "Result failed", item(composed), { upstream });
    expect(out).toEqual({ ...identity, outcome: "failed", error });
  });

  test("Result failed passes on nothing Resend wrote as text, and no address", async () => {
    for (const { item } of FAILURES) {
      const out = await run(file, "Result failed", item(composed), { upstream });
      expect(JSON.stringify(out)).not.toMatch(/@|ana|ben|invalid|forbidden|wrong|requests\./i);
    }
  });

  test("Result failed finds the email in Compose, whatever else is in the item it was handed", async () => {
    // The identity is read from the email that was composed, and not from what n8n copied into the error item.
    const stranger = { ...REAL_401({}), eventId: "not-this", loanId: "not-this", date: "1999-01-01" };
    const out = await run(file, "Result failed", stranger, { upstream });
    expect(out).toEqual({ ...identity, outcome: "failed", error: "Resend 401 validation_error" });
  });

  test("Result sent and Result failed read the email of their own item, one for each", async () => {
    const two = [
      { ...composed, ...(identity.kind === "notification" ? { eventId: "evtA" } : { loanId: "loanA" }) },
      { ...composed, ...(identity.kind === "notification" ? { eventId: "evtB" } : { loanId: "loanB" }) },
    ];
    const ids = identity.kind === "notification" ? ["evtA", "evtB"] : ["loanA", "loanB"];
    const sent = await runCode(file, "Result sent", { items: [{}, {}], upstream: { [composeName]: two } });
    expect(sent.map((item) => item.outcome)).toEqual(["sent", "sent"]);
    expect(sent.map((item) => item.eventId ?? item.loanId)).toEqual(ids);
    const failed = await runCode(file, "Result failed", {
      items: [REAL_401(two[0]), answered(two[1], 429, { name: "rate_limit_exceeded" })],
      upstream: { [composeName]: two },
    });
    expect(failed.map((item) => item.eventId ?? item.loanId)).toEqual(ids);
    expect(failed.map((item) => item.error)).toEqual(["Resend 401 validation_error", "Resend 429 rate_limit_exceeded"]);
  });

  test("Result failed falls back on error.status when n8n gives no details, and reports a status that is not one as no answer", async () => {
    const bare = (error: Json): Json => ({ ...composed, error });
    expect((await run(file, "Result failed", bare({ status: 503 }), { upstream })).error).toBe("Resend 503");
    expect((await run(file, "Result failed", bare({ status: 12 }), { upstream })).error).toBe("network error");
    expect((await run(file, "Result failed", bare({ status: "soon" }), { upstream })).error).toBe("network error");
    expect((await run(file, "Result failed", bare({ status: 700 }), { upstream })).error).toBe("network error");
    expect((await run(file, "Result failed", { error: "something went wrong" }, { upstream })).error).toBe("network error");
    expect((await run(file, "Result failed", {}, { upstream })).error).toBe("network error");
  });
});

// Each of the two workflows that send emails has its own copy of Build result request, because n8n has no
// code shared between nodes, and the copies are meant to stay the same. Each is tried here on its own, with the
// email of its own workflow: a notification is told apart by its event, a reminder by its loan and the day it is
// for. The scrub in this node is where text that came from Resend is made safe before it goes to the app, so it
// is pinned for both.
const RESULT_ROWS: Array<[string, string, Json, string]> = [
  ["loan notification", NOTIFY, { kind: "notification", eventId: "evt1" }, '{"kind":"notification","eventId":"evt1","outcome":"sent"}'],
  ["overdue reminders", REMIND, { kind: "reminder", loanId: "loan1", date: "2026-12-10" }, '{"kind":"reminder","loanId":"loan1","date":"2026-12-10","outcome":"sent"}'],
];

describe.each(RESULT_ROWS)("Build result request in the %s workflow", (_name, file, identity, sentBody) => {
  const result = (outcome: string, more: Json = {}): Json => ({ ...identity, outcome, ...more });
  const build = (item: Json) => run(file, "Build result request", item, { now: NOW });
  // What the body starts with, in the order the app is sent it: the email's identity, then the outcome.
  const plainKeys = [...Object.keys(identity), "outcome"];

  test("is a flat JSON body of the email's identity and the outcome, and the canonical text for POST /automation/results", async () => {
    expect(await build(result("sent"))).toEqual({
      body: sentBody,
      timestamp: "1796860800",
      canonical: `1796860800\nPOST\n/automation/results\n${sentBody}`,
    });
    // A failed one has its reason after the outcome.
    const failed = await build(result("failed", { error: "Resend 401" }));
    expect(JSON.parse(text(failed.body))).toEqual({ ...identity, outcome: "failed", error: "Resend 401" });
  });

  test("has an error only when the email failed and there is something to say, and never a null", async () => {
    const keys = async (item: Json) => Object.keys(JSON.parse(text((await build(item)).body)));
    expect(await keys(result("sent"))).toEqual(plainKeys);
    // A sent email carries no error, whatever was passed along with it.
    expect(await keys(result("sent", { error: "late failure" }))).toEqual(plainKeys);
    for (const error of [undefined, null, "", "   ", "\n"]) {
      expect(await keys(result("failed", { error }))).toEqual(plainKeys);
    }
    expect(await keys(result("failed", { error: "Resend 500" }))).toEqual([...plainKeys, "error"]);
    for (const item of [result("failed", { error: "x" }), result("sent")]) {
      expect(text((await build(item)).body)).not.toContain("null");
    }
  });

  test.each(scrubCases())("scrubs the error: %j -> %j", async (input, expected) => {
    const sent = JSON.parse(text((await build(result("failed", { error: input }))).body)) as Json;
    if (expected === "") expect(sent).not.toHaveProperty("error");
    else expect(sent.error).toBe(expected);
  });

  test("signed with the app's secret, the app accepts it, for POST /automation/results and for no other path or body", async () => {
    const workflow = loadWorkflow(file);
    for (const item of [result("sent"), result("failed", { error: "Resend 401 validation_error" })]) {
      const built = await build(item);
      const signedItem = runCrypto(findNode(workflow, "Sign result request"), built, SECRETS);
      const request = describeRequest(findNode(workflow, "Report result"), { json: signedItem });
      expect(request.method).toBe("POST");
      expect(request.url).toBe(`${FAKE_SETTINGS.LENDLOOP_API_URL}/automation/results`);
      expect(request.body).toBe(built.body);
      expect(request.headers["content-type"]).toBe("application/json");
      expect(request.headers["x-lendloop-timestamp"]).toBe("1796860800");
      expect(request.headers["x-lendloop-signature"]).toMatch(/^v1=[0-9a-f]{64}$/);
      expect(await appVerdict(request, SECRET)).toEqual({ ok: true });
      // The same headers on another body or another path are not accepted.
      expect(await appVerdict({ ...request, body: `${request.body} ` }, SECRET)).toEqual({ ok: false, reason: "mismatch" });
      expect(await appVerdict({ ...request, url: `${FAKE_SETTINGS.LENDLOOP_API_URL}/automation/failures` }, SECRET)).toEqual({ ok: false, reason: "mismatch" });
    }
  });
});

// Code that is the same text in more than one node, because n8n has no code shared between nodes. Each copy is
// tried where it is, but a copy that changes while the tests were written for the other would never be noticed,
// so the copies are also held to be the same text.
const codeOf = (file: string, node: string) => text(findNode(readWorkflow(file), node).parameters.jsCode);

// The text of one top-level definition in a Code node: from the line that starts it to the line that ends the
// statement (one that ends in a semicolon and is not followed by an indented line).
function definition(code: string, name: string): string {
  const lines = code.split("\n");
  const first = lines.findIndex((line) => line.startsWith(`const ${name} = `));
  if (first < 0) throw new Error(`no definition of ${name}`);
  let last = first;
  while (last < lines.length - 1 && !(lines[last].endsWith(";") && !/^\s/.test(lines[last + 1]))) last++;
  return lines.slice(first, last + 1).join("\n");
}

describe("the Code nodes that are repeated", () => {
  test("Check signature and Build result request are the same text in the notification and in the reminders workflow", () => {
    for (const name of ["Check signature", "Build result request"]) {
      expect(codeOf(REMIND, name), name).toBe(codeOf(NOTIFY, name));
    }
  });

  test("Build signed string is the same text in both, but for the path of its own webhook", () => {
    const loan = codeOf(NOTIFY, "Build signed string");
    const remind = codeOf(REMIND, "Build signed string");
    expect(loan).toContain(`const PATH = "${LOAN_EVENT_PATH}";`);
    expect(remind).toContain(`const PATH = "${RUN_REMINDERS_PATH}";`);
    // Each path is in its own once, and with the paths taken out the two are one text.
    expect(loan.split(LOAN_EVENT_PATH)).toHaveLength(2);
    expect(remind.split(RUN_REMINDERS_PATH)).toHaveLength(2);
    expect(loan.replace(LOAN_EVENT_PATH, "<path>")).toBe(remind.replace(RUN_REMINDERS_PATH, "<path>"));
  });

  test("the scrub that masks addresses is the same text in Build result request and in Build failure report", () => {
    const result = codeOf(NOTIFY, "Build result request");
    const failure = codeOf(ERRORS, "Build failure report");
    for (const name of ["EMAIL_LIKE", "scrub"]) expect(definition(failure, name), name).toBe(definition(result, name));
  });

  test("the helpers that put a value on one line and write a date are the same text in the two composers, and in the failure report", () => {
    const email = codeOf(NOTIFY, "Compose email");
    const reminder = codeOf(REMIND, "Compose reminder");
    for (const name of ["MONTHS", "one", "filled", "isObject", "date"]) {
      expect(definition(reminder, name), name).toBe(definition(email, name));
    }
    expect(definition(codeOf(ERRORS, "Build failure report"), "one")).toBe(definition(email, "one"));
  });
});

// ============================================================================================
// What was asked of the app, and what it was told when a run failed
// ============================================================================================

describe("Build overdue request", () => {
  test("is GET /automation/overdue with an empty body, and signed it is the app's vector", async () => {
    const [, get] = vectors.cases;
    const out = await run(REMIND, "Build overdue request", {}, { now: get.timestamp * 1000 });
    expect(out.timestamp).toBe(String(get.timestamp));
    expect(out.canonical).toBe(canonicalString({ method: "GET", path: "/automation/overdue", body: "", timestamp: get.timestamp }));
    const signed = runCrypto(findNode(loadWorkflow(REMIND), "Sign overdue request"), out, SECRETS);
    expect(`v1=${text(signed.signature)}`).toBe(get.signature);
  });

  test("comes out the same whether the schedule or the webhook started the run", async () => {
    const schedule = await run(REMIND, "Build overdue request", { timestamp: "2026-12-10T08:00:00.000+00:00" }, { now: NOW });
    const webhook = await run(REMIND, "Build overdue request", { valid: true, reason: null, payload: { requestedAt: 1 } }, { now: NOW });
    expect(schedule).toEqual(webhook);
  });

  test("Fetch overdue sends it signed, and the app accepts it", async () => {
    const workflow = loadWorkflow(REMIND);
    const built = await run(REMIND, "Build overdue request", {}, { now: NOW });
    const signed = runCrypto(findNode(workflow, "Sign overdue request"), built, SECRETS);
    const request = describeRequest(findNode(workflow, "Fetch overdue"), { json: signed });
    expect(request).toEqual({
      method: "GET",
      url: `${FAKE_SETTINGS.LENDLOOP_API_URL}/automation/overdue`,
      headers: { "x-lendloop-timestamp": "1796860800", "x-lendloop-signature": expect.stringMatching(/^v1=[0-9a-f]{64}$/) },
      body: undefined,
    });
    expect(await appVerdict(request, SECRET)).toEqual({ ok: true });
  });
});

// What n8n tells an error workflow about a run that failed, as the docs and the Error Trigger node
// give it.
function errorData(change: Json = {}): Json {
  return {
    execution: {
      id: "231",
      url: "http://n8n.lendloop.test/execution/231",
      error: { message: "The resource you are requesting could not be found", stack: "Error: ..." },
      lastNodeExecuted: "Report result",
      mode: "webhook",
    },
    workflow: { id: "lendloopNotify01", name: "LendLoop · Loan notification" },
    ...change,
  };
}

describe("Build failure report", () => {
  const report = (data: Json, now: number = NOW) => run(ERRORS, "Build failure report", data, { now });
  const sent = (out: Json) => JSON.parse(text(out.body)) as Json;

  test("tells the app the run, the workflow, the node and the message, and signs POST /automation/failures", async () => {
    const out = await report(errorData());
    expect(sent(out)).toEqual({
      executionId: "231",
      workflow: "LendLoop · Loan notification",
      node: "Report result",
      message: "The resource you are requesting could not be found",
    });
    expect(Object.keys(sent(out))).toEqual(["executionId", "workflow", "node", "message"]);
    expect(out.timestamp).toBe("1796860800");
    expect(out.canonical).toBe(`1796860800\nPOST\n/automation/failures\n${text(out.body)}`);
  });

  test("the app accepts it, from the HTTP node's own headers and body", async () => {
    const workflow = loadWorkflow(ERRORS);
    const built = await report(errorData());
    const signed = runCrypto(findNode(workflow, "Sign failure report"), built, SECRETS);
    const request = describeRequest(findNode(workflow, "Report failure"), { json: signed });
    expect(request.method).toBe("POST");
    expect(request.url).toBe(`${FAKE_SETTINGS.LENDLOOP_API_URL}/automation/failures`);
    expect(request.body).toBe(built.body);
    expect(await appVerdict(request, SECRET)).toEqual({ ok: true });
  });

  test("the run is its execution id as text, and without one it is unsaved:<workflow id>:<ms>", async () => {
    expect(sent(await report(errorData({ execution: { id: 77, lastNodeExecuted: "A", error: { message: "m" } } }))).executionId).toBe("77");
    for (const execution of [{ lastNodeExecuted: "A", error: { message: "m" } }, { id: null }, { id: "" }]) {
      const out = await report(errorData({ execution }));
      expect(sent(out).executionId).toBe(`unsaved:lendloopNotify01:${NOW}`);
    }
    const noWorkflow = await report({ execution: { error: { message: "m" } } });
    expect(sent(noWorkflow).executionId).toBe(`unsaved:unknown:${NOW}`);
  });

  test("leaves the node out when it is not known, never sends a null, and always has a workflow and a message", async () => {
    const out = sent(await report(errorData({ execution: { id: "5", error: { message: "boom" } } })));
    expect(out).toEqual({ executionId: "5", workflow: "LendLoop · Loan notification", message: "boom" });
    const bare = sent(await report({}));
    expect(Object.keys(bare)).toEqual(["executionId", "workflow", "message"]);
    expect(bare.workflow).toBe("unknown workflow");
    expect(String(bare.message).length).toBeGreaterThan(0);
    expect(JSON.stringify(bare)).not.toContain("null");
  });

  test("reads a failed trigger, which has a trigger in place of an execution", async () => {
    const out = sent(
      await report({
        trigger: { error: { message: "Schedule could not start", node: { name: "Every day at 08:00 UTC" } }, mode: "trigger" },
        workflow: { id: "lendloopRemind01", name: "LendLoop · Overdue reminders" },
      }),
    );
    expect(out).toEqual({
      executionId: `unsaved:lendloopRemind01:${NOW}`,
      workflow: "LendLoop · Overdue reminders",
      node: "Every day at 08:00 UTC",
      message: "Schedule could not start",
    });
  });

  test.each(scrubCases())("scrubs the message, the workflow and the node: %j -> %j", async (input, expected) => {
    const out = sent(
      await report(
        errorData({
          execution: { id: "9", lastNodeExecuted: input, error: { message: input } },
          workflow: { id: "w", name: input },
        }),
      ),
    );
    expect(out.message).toBe(expected === "" ? "no message" : expected);
    expect(out.workflow).toBe(expected === "" ? "unknown workflow" : expected);
    if (expected === "") expect(out).not.toHaveProperty("node");
    else expect(out.node).toBe(expected);
  });

  test("emails the operator the workflow, the node, the message and the run, under a subject of one line, with a key per run", async () => {
    const out = await report(errorData());
    expect(out.operator).toEqual({
      from: FAKE_SETTINGS.EMAIL_FROM,
      to: FAKE_SETTINGS.OPERATOR_EMAIL,
      subject: "LendLoop automation error in LendLoop · Loan notification",
      text: "Workflow: LendLoop · Loan notification\nNode: Report result\nMessage: The resource you are requesting could not be found\nExecution: 231",
      idempotencyKey: "failure:231",
    });
    const unknown = await report(errorData({ execution: { id: "5", error: { message: "boom" } } }));
    expect((unknown.operator as Json).text).toBe("Workflow: LendLoop · Loan notification\nMessage: boom\nExecution: 5");
    const spread = await report(errorData({ workflow: { id: "w", name: "A\r\n  B\tC" } }));
    expect((spread.operator as Json).subject).toBe("LendLoop automation error in A B C");
  });

  test("the operator's email says nothing the app is not told: an address in the message is masked there too", async () => {
    const out = await report(errorData({ execution: { id: "5", error: { message: "bad address ana@lendloop.test here" } } }));
    expect(JSON.stringify(out)).not.toContain("ana@");
    expect((out.operator as Json).text).toContain("Message: bad address [email] here");
  });

  test("the failure and the operator's email are one run's, so a retry of either is the same", async () => {
    const a = await report(errorData());
    const b = await report(errorData());
    expect((a.operator as Json).idempotencyKey).toBe((b.operator as Json).idempotencyKey);
  });
});

// ============================================================================================
// What goes out over HTTP
// ============================================================================================

const HTTP_NODES: Array<[string, string, { onError?: string }]> = [
  [NOTIFY, "Send email", { onError: "continueErrorOutput" }],
  [NOTIFY, "Report result", {}],
  [REMIND, "Fetch overdue", {}],
  [REMIND, "Send reminder", { onError: "continueErrorOutput" }],
  [REMIND, "Report result", {}],
  [ERRORS, "Report failure", { onError: "continueRegularOutput" }],
  [ERRORS, "Email operator", { onError: "continueRegularOutput" }],
];

describe("the HTTP nodes", () => {
  test.each(HTTP_NODES)("%s, %s: tries three times, two seconds apart, gives up on a request after ten seconds, and fails the way it should", (file, name, { onError }) => {
    const node = findNode(readWorkflow(file), name);
    expect(node.type).toBe("n8n-nodes-base.httpRequest");
    expect(node.retryOnFail).toBe(true);
    expect(node.maxTries).toBe(3);
    expect(node.waitBetweenTries).toBe(2000);
    expect((node.parameters.options as { timeout?: number } | undefined)?.timeout).toBe(10000);
    expect(node.onError).toBe(onError);
  });

  test("every HTTP node of the three is one of those, so none is left without these settings", () => {
    const names = [NOTIFY, REMIND, ERRORS].flatMap((file) =>
      readWorkflow(file)
        .nodes.filter((node) => node.type === "n8n-nodes-base.httpRequest")
        .map((node) => `${file} ${node.name}`),
    );
    expect(names.sort()).toEqual(HTTP_NODES.map(([file, name]) => `${file} ${name}`).sort());
  });

  describe("sending an email through Resend", () => {
    test.each([
      [NOTIFY, "Send email"],
      [REMIND, "Send reminder"],
      [ERRORS, "Email operator"],
    ])("%s, %s: POSTs to Resend with the Resend credential, and no other", (file, name) => {
      const node = findNode(readWorkflow(file), name);
      expect(node.parameters).toMatchObject({
        method: "POST",
        url: "https://api.resend.com/emails",
        authentication: "genericCredentialType",
        genericAuthType: "httpBearerAuth",
      });
      expect(node.credentials).toEqual({ httpBearerAuth: { id: "lendloopResend01", name: "Resend API" } });
    });

    test("Send email sends the composed email as JSON, with the idempotency key of the notification", async () => {
      const composed = await compose(payload({ idempotencyKey: "evt1:retry-1" }));
      const request = describeRequest(findNode(loadWorkflow(NOTIFY), "Send email"), { json: composed });
      expect(request.method).toBe("POST");
      expect(request.url).toBe("https://api.resend.com/emails");
      expect(request.headers).toEqual({ "idempotency-key": "evt1:retry-1", "content-type": "application/json" });
      expect(JSON.parse(text(request.body))).toEqual({
        from: FAKE_SETTINGS.EMAIL_FROM,
        to: ["ana@lendloop.test"],
        subject: composed.subject,
        text: composed.text,
      });
      expect(Object.keys(JSON.parse(text(request.body)))).toEqual(["from", "to", "subject", "text"]);
    });

    test("Send reminder sends the same, with the key overdue:<loan>:<day>", async () => {
      const composed = await run(REMIND, "Compose reminder", reminder());
      const request = describeRequest(findNode(loadWorkflow(REMIND), "Send reminder"), { json: composed });
      expect(request.headers["idempotency-key"]).toBe("overdue:loan1:2026-12-10");
      expect(JSON.parse(text(request.body))).toEqual({
        from: FAKE_SETTINGS.EMAIL_FROM,
        to: ["ana@lendloop.test"],
        subject: composed.subject,
        text: composed.text,
      });
    });

    test("Send reminder sends five emails a second at most, so a long list stays under Resend's ten requests a second", () => {
      const options = findNode(readWorkflow(REMIND), "Send reminder").parameters.options as {
        batching?: { batch?: { batchSize?: number; batchInterval?: number } };
      };
      const { batchSize = Infinity, batchInterval = 0 } = options.batching?.batch ?? {};
      expect(batchSize).toBe(5);
      expect(batchInterval).toBe(1000);
      expect(batchSize / (batchInterval / 1000)).toBeLessThanOrEqual(10);
      // One email at a time needs no throttle: Send email sends the single one of a notification.
      expect((findNode(readWorkflow(NOTIFY), "Send email").parameters.options as Record<string, unknown>).batching).toBeUndefined();
    });

    test("Email operator sends the operator's email, with the key failure:<run>", async () => {
      const built = await run(ERRORS, "Build failure report", errorData(), { now: NOW });
      const signed = runCrypto(findNode(loadWorkflow(ERRORS), "Sign failure report"), built, SECRETS);
      // It runs after Report failure, whose answer is all that is in front of it.
      const request = describeRequest(findNode(loadWorkflow(ERRORS), "Email operator"), {
        json: { recorded: true },
        nodes: { "Build failure report": [built], "Sign failure report": [signed] },
      });
      expect(request.headers).toEqual({ "idempotency-key": "failure:231", "content-type": "application/json" });
      expect(JSON.parse(text(request.body))).toEqual({
        from: FAKE_SETTINGS.EMAIL_FROM,
        to: [FAKE_SETTINGS.OPERATOR_EMAIL],
        subject: "LendLoop automation error in LendLoop · Loan notification",
        text: "Workflow: LendLoop · Loan notification\nNode: Report result\nMessage: The resource you are requesting could not be found\nExecution: 231",
      });
    });

    test("a delivery the app makes twice is the same send for Resend, and a retry by an admin is a new one", async () => {
      const first = await compose(payload());
      const again = await compose(payload());
      const retry = await compose(payload({ idempotencyKey: "evt1:retry-1" }));
      const key = async (composed: Json) =>
        describeRequest(findNode(loadWorkflow(NOTIFY), "Send email"), { json: composed }).headers["idempotency-key"];
      expect(await key(first)).toBe(await key(again));
      expect(await key(first)).toBe("evt1");
      expect(await key(retry)).toBe("evt1:retry-1");
      // And two different events never share one.
      expect(await key(await compose(payload({ eventId: "evt2", idempotencyKey: "evt2" })))).toBe("evt2");
    });
  });

  describe("telling the app", () => {
    test.each([
      [NOTIFY, "Report result", "/automation/results"],
      [REMIND, "Report result", "/automation/results"],
      [ERRORS, "Report failure", "/automation/failures"],
      [REMIND, "Fetch overdue", "/automation/overdue"],
    ])("%s, %s: goes to the app's address with the path %s, and carries no credential, only the two signature headers", (file, name, route) => {
      const node = findNode(readWorkflow(file), name);
      expect(node.parameters.url).toBe(`__LENDLOOP_API_URL__${route}`);
      expect(node.credentials).toBeUndefined();
      expect(node.parameters.authentication ?? "none").toBe("none");
      const headers = (node.parameters.headerParameters as { parameters: Array<{ name: string; value: string }> }).parameters;
      expect(headers).toEqual([
        { name: "X-LendLoop-Timestamp", value: "={{ $json.timestamp }}" },
        { name: "X-LendLoop-Signature", value: "={{ 'v1=' + $json.signature }}" },
      ]);
      expect(node.parameters.method).toBe(name === "Fetch overdue" ? "GET" : "POST");
    });

    test.each([
      [NOTIFY, "Report result"],
      [REMIND, "Report result"],
      [ERRORS, "Report failure"],
    ])("%s, %s: sends the body as the string it was signed as, not as a JSON value n8n writes again", (file, name) => {
      const node = findNode(readWorkflow(file), name);
      expect(node.parameters).toMatchObject({
        sendBody: true,
        contentType: "raw",
        rawContentType: "application/json",
        body: "={{ $json.body }}",
      });
    });
  });

  test("the two signing steps use the outbound credential, and the check of a request in uses the inbound one", () => {
    for (const [file, names] of [
      [NOTIFY, ["Sign result request"]],
      [REMIND, ["Sign overdue request", "Sign result request"]],
      [ERRORS, ["Sign failure report"]],
    ] as Array<[string, string[]]>) {
      for (const name of names) {
        const node = findNode(readWorkflow(file), name);
        expect(node.credentials, name).toEqual({ crypto: { id: "lendloopOutSig01", name: "LendLoop outbound signing" } });
        expect(node.parameters).toMatchObject({ action: "hmac", type: "SHA256", encoding: "hex", dataPropertyName: "signature", value: "={{ $json.canonical }}" });
      }
    }
    // With two different secrets, each step signs with its own.
    const secrets = { lendloopInSign01: SECRET, lendloopOutSig01: OUT_SECRET };
    const text1 = { canonical: "a\nPOST\n/x\n{}" };
    expect(runCrypto(findNode(loadWorkflow(NOTIFY), "Sign result request"), text1, secrets).signature).toBe(hmacHex(OUT_SECRET, text1.canonical));
    expect(runCrypto(findNode(loadWorkflow(NOTIFY), "Expected signature"), text1, secrets).expected).toBe(hmacHex(SECRET, text1.canonical));
  });

  test("only these nodes use a credential, and only the three the stack holds", () => {
    const used: string[] = [];
    for (const file of [NOTIFY, REMIND, ERRORS]) {
      for (const node of readWorkflow(file).nodes) {
        for (const [type, credential] of Object.entries(node.credentials ?? {})) used.push(`${node.name}:${type}:${credential.id}`);
      }
    }
    expect(new Set(used.map((entry) => entry.split(":").slice(1).join(":")))).toEqual(
      new Set(["crypto:lendloopInSign01", "crypto:lendloopOutSig01", "httpBearerAuth:lendloopResend01"]),
    );
  });
});

// ============================================================================================
// How the pieces are joined
// ============================================================================================

function targets(workflow: Workflow, from: string): string[][] {
  return (workflow.connections[from]?.main ?? []).map((output) => output.map((connection) => connection.node));
}

describe("the wiring", () => {
  test("loan notification: verify, answer, compose, send, then tell the app how it went", () => {
    const w = readWorkflow(NOTIFY);
    expect(targets(w, "Loan event webhook")).toEqual([["Build signed string"]]);
    expect(targets(w, "Build signed string")).toEqual([["Expected signature"]]);
    expect(targets(w, "Expected signature")).toEqual([["Check signature"]]);
    expect(targets(w, "Check signature")).toEqual([["Signature valid?"]]);
    expect(targets(w, "Signature valid?")).toEqual([["Respond 202"], ["Respond 401"]]);
    expect(targets(w, "Respond 202")).toEqual([["Compose email"]]);
    expect(targets(w, "Respond 401")).toEqual([]);
    expect(targets(w, "Compose email")).toEqual([["Send email"]]);
    // The first output of a node set to continue on its error output is the answer, the last the error.
    expect(targets(w, "Send email")).toEqual([["Result sent"], ["Result failed"]]);
    expect(targets(w, "Result sent")).toEqual([["Build result request"]]);
    expect(targets(w, "Result failed")).toEqual([["Build result request"]]);
    expect(targets(w, "Build result request")).toEqual([["Sign result request"]]);
    expect(targets(w, "Sign result request")).toEqual([["Report result"]]);
    expect(targets(w, "Report result")).toEqual([]);
  });

  test("overdue reminders: the schedule and the webhook both lead to the one request for the overdue loans", () => {
    const w = readWorkflow(REMIND);
    expect(targets(w, "Every day at 08:00 UTC")).toEqual([["Build overdue request"]]);
    expect(targets(w, "Run reminders webhook")).toEqual([["Build signed string"]]);
    expect(targets(w, "Build signed string")).toEqual([["Expected signature"]]);
    expect(targets(w, "Expected signature")).toEqual([["Check signature"]]);
    expect(targets(w, "Check signature")).toEqual([["Signature valid?"]]);
    expect(targets(w, "Signature valid?")).toEqual([["Respond 202"], ["Respond 401"]]);
    expect(targets(w, "Respond 202")).toEqual([["Build overdue request"]]);
    expect(targets(w, "Respond 401")).toEqual([]);
    expect(targets(w, "Build overdue request")).toEqual([["Sign overdue request"]]);
    expect(targets(w, "Sign overdue request")).toEqual([["Fetch overdue"]]);
    expect(targets(w, "Fetch overdue")).toEqual([["Split Out"]]);
    expect(targets(w, "Split Out")).toEqual([["Compose reminder"]]);
    expect(targets(w, "Compose reminder")).toEqual([["Send reminder"]]);
    expect(targets(w, "Send reminder")).toEqual([["Result sent"], ["Result failed"]]);
    expect(targets(w, "Result sent")).toEqual([["Build result request"]]);
    expect(targets(w, "Result failed")).toEqual([["Build result request"]]);
    expect(targets(w, "Build result request")).toEqual([["Sign result request"]]);
    expect(targets(w, "Sign result request")).toEqual([["Report result"]]);
  });

  test("error reporter: tell the app, then the operator, whatever the app answered", () => {
    const w = readWorkflow(ERRORS);
    expect(targets(w, "Error Trigger")).toEqual([["Build failure report"]]);
    expect(targets(w, "Build failure report")).toEqual([["Sign failure report"]]);
    expect(targets(w, "Sign failure report")).toEqual([["Report failure"]]);
    expect(targets(w, "Report failure")).toEqual([["Email operator"]]);
    expect(targets(w, "Email operator")).toEqual([]);
  });

  test("the reminders run daily at 08:00, in the workflow's own time zone, UTC, and the list is split on reminders", () => {
    const w = readWorkflow(REMIND);
    const schedule = findNode(w, "Every day at 08:00 UTC");
    expect(schedule.type).toBe("n8n-nodes-base.scheduleTrigger");
    expect(schedule.parameters.rule).toEqual({
      interval: [{ field: "days", daysInterval: 1, triggerAtHour: 8, triggerAtMinute: 0 }],
    });
    const split = findNode(w, "Split Out");
    expect(split.type).toBe("n8n-nodes-base.splitOut");
    expect(split.parameters).toMatchObject({ fieldToSplitOut: "reminders", include: "noOtherFields" });
  });

  test("every Code node is JavaScript, and says which mode it runs in", () => {
    for (const file of [NOTIFY, REMIND, ERRORS]) {
      for (const node of readWorkflow(file).nodes.filter((n: WorkflowNode) => n.type === "n8n-nodes-base.code")) {
        expect(node.typeVersion).toBe(2);
        expect(node.parameters.language ?? "javaScript", node.name).toBe("javaScript");
        expect(["runOnceForAllItems", "runOnceForEachItem"], node.name).toContain(node.parameters.mode);
        expect(typeof node.parameters.jsCode).toBe("string");
      }
    }
  });
});
