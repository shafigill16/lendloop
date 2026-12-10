import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { checkDirectory, checkWorkflow } from "./check-n8n-exports.mjs";

const SCRIPT = fileURLToPath(new URL("./check-n8n-exports.mjs", import.meta.url));

// A workflow export that breaks no rule. Each test below breaks exactly one rule in a copy of it. The
// values are made up and low in entropy on purpose, so no secret scanner mistakes them for real
// ones.
function cleanWorkflow(id = "lendloopNotify01") {
  return {
    id,
    name: "LendLoop notification",
    active: false,
    nodes: [
      {
        id: "n1",
        name: "Webhook",
        type: "n8n-nodes-base.webhook",
        typeVersion: 2,
        position: [0, 0],
        webhookId: "00000000-0000-4000-8000-000000000000",
        parameters: {
          httpMethod: "POST",
          path: "lendloop-loan-event",
          responseMode: "responseNode",
          options: { rawBody: true },
        },
      },
      {
        id: "n2",
        name: "Check the signature",
        type: "n8n-nodes-base.crypto",
        typeVersion: 1,
        position: [200, 0],
        parameters: { action: "hmac", type: "SHA256", value: "={{ $json.signedText }}" },
        credentials: { crypto: { id: "lendloopInSign01", name: "LendLoop inbound signing" } },
      },
      {
        id: "n3",
        name: "Send the email",
        type: "n8n-nodes-base.httpRequest",
        typeVersion: 4,
        position: [400, 0],
        retryOnFail: true,
        parameters: {
          method: "POST",
          url: "https://api.resend.com/emails",
          // An expression that names a field called "email" is not an address.
          jsonBody: "={{ { from: '__EMAIL_FROM__', to: $json.recipient.email } }}",
        },
        credentials: { httpBearerAuth: { id: "lendloopResend01", name: "Resend API" } },
      },
      {
        id: "n4",
        name: "Tell LendLoop how it went",
        type: "n8n-nodes-base.httpRequest",
        typeVersion: 4,
        position: [600, 0],
        retryOnFail: true,
        parameters: {
          method: "POST",
          url: "__LENDLOOP_API_URL__/automation/results",
          // A header built from an expression: "Bearer" is followed by no token.
          headerParameters: { parameters: [{ name: "Authorization", value: "Bearer {{ $json.token }}" }] },
          note: "Sent to __OPERATOR_EMAIL__ when it fails.",
        },
      },
    ],
    connections: {},
    settings: id === "lendloopErrors01" ? {} : { errorWorkflow: "lendloopErrors01" },
    pinData: {},
    meta: { templateCredsSetupCompleted: true },
  };
}

// A copy of the clean workflow after `change` has run on it, written out as the text of a file.
function broken(change, id) {
  const workflow = cleanWorkflow(id);
  change(workflow);
  return JSON.stringify(workflow);
}

const nodeOf = (workflow, type) => workflow.nodes.find((node) => node.type === type);

// Pieces of things that look like secrets, joined here so that this file never holds one whole.
const FAKE_RESEND_KEY = "re_" + "x".repeat(24);
const FAKE_HEX = "ab".repeat(32);
const FAKE_BEARER = "Bearer " + "ab".repeat(12);

describe("a workflow that breaks no rule", () => {
  test.each(["lendloopNotify01", "lendloopRemind01", "lendloopErrors01"])("%s passes", (id) => {
    expect(checkWorkflow(JSON.stringify(cleanWorkflow(id)))).toEqual([]);
  });

  test("an n8n expression that names an email field is not an email address", () => {
    const text = JSON.stringify(cleanWorkflow());
    expect(text).toContain("recipient.email");
    expect(checkWorkflow(text)).toEqual([]);
  });

  test('"Bearer" followed by an expression, or by a short word, is not a token', () => {
    const text = broken((w) => {
      nodeOf(w, "n8n-nodes-base.httpRequest").parameters.note = "Bearer token goes here";
    });
    expect(checkWorkflow(text)).toEqual([]);
  });

  test("a snake_case word that happens to hold re_ is not a Resend key", () => {
    // "more_reminder_notifications" holds re_ followed by more than 16 word characters.
    const text = broken((w) => {
      nodeOf(w, "n8n-nodes-base.httpRequest").parameters.note = "more_reminder_notifications";
    });
    expect(checkWorkflow(text)).toEqual([]);
  });
});

describe("where a Resend key is still found", () => {
  // A real key follows a quote, an equals sign, a space or "Bearer ", never a letter or a digit.
  test.each([
    ["on its own", FAKE_RESEND_KEY],
    ["after an equals sign", "key=" + FAKE_RESEND_KEY],
    ["in quotes", `'${FAKE_RESEND_KEY}'`],
    ["after a space", "send with " + FAKE_RESEND_KEY],
    ["after Bearer", "Bearer " + FAKE_RESEND_KEY],
  ])("%s", (_, text) => {
    const problems = checkWorkflow(
      broken((w) => (nodeOf(w, "n8n-nodes-base.httpRequest").parameters.apiKey = text)),
    );
    expect(problems).toContainEqual(expect.stringContaining("Resend API key"));
  });
});

describe("one problem for each rule", () => {
  test("a file that is not JSON", () => {
    expect(checkWorkflow("{ not json")).toEqual([expect.stringContaining("not valid JSON")]);
  });

  test("an id that is not one of the three workflows", () => {
    const problems = checkWorkflow(broken((w) => (w.id = "someoneElse01")));
    expect(problems).toEqual([expect.stringContaining("id must be one of")]);
  });

  test("pinned test data", () => {
    const problems = checkWorkflow(
      broken((w) => (w.pinData = { Webhook: [{ json: { toolName: "Drill" } }] })),
    );
    expect(problems).toEqual([expect.stringContaining("pinData")]);
  });

  test("an empty pinData is fine", () => {
    expect(checkWorkflow(broken((w) => (w.pinData = {})))).toEqual([]);
  });

  test("meta.instanceId", () => {
    const problems = checkWorkflow(broken((w) => (w.meta.instanceId = "0".repeat(10))));
    expect(problems).toEqual([expect.stringContaining("meta.instanceId")]);
  });

  test("a credential that is not one of the three", () => {
    const problems = checkWorkflow(
      broken((w) => (nodeOf(w, "n8n-nodes-base.crypto").credentials.crypto.id = "abc123")),
    );
    expect(problems).toEqual([expect.stringContaining("credential id")]);
  });

  test("a credential with no id", () => {
    const problems = checkWorkflow(
      broken((w) => delete nodeOf(w, "n8n-nodes-base.crypto").credentials.crypto.id),
    );
    expect(problems).toEqual([expect.stringContaining("credential")]);
  });

  test("a Resend API key", () => {
    const problems = checkWorkflow(
      broken((w) => (nodeOf(w, "n8n-nodes-base.httpRequest").parameters.apiKey = FAKE_RESEND_KEY)),
    );
    expect(problems).toEqual([expect.stringContaining("Resend API key")]);
  });

  test("a 64-character hex string", () => {
    const problems = checkWorkflow(
      broken((w) => (nodeOf(w, "n8n-nodes-base.crypto").parameters.secret = FAKE_HEX)),
    );
    expect(problems).toEqual([expect.stringContaining("64 hex")]);
  });

  test("a Bearer token", () => {
    const problems = checkWorkflow(
      broken((w) => (nodeOf(w, "n8n-nodes-base.httpRequest").parameters.header = FAKE_BEARER)),
    );
    expect(problems).toEqual([expect.stringContaining("Bearer token")]);
  });

  test("a private key", () => {
    const problems = checkWorkflow(
      broken((w) => (nodeOf(w, "n8n-nodes-base.crypto").parameters.key = "-----" + "BEGIN KEY-----")),
    );
    expect(problems).toEqual([expect.stringContaining("private key")]);
  });

  test("an email address", () => {
    const problems = checkWorkflow(
      broken((w) => (nodeOf(w, "n8n-nodes-base.httpRequest").parameters.note = "mail jo@example.org now")),
    );
    expect(problems).toEqual([expect.stringContaining("email address")]);
  });

  test("localhost", () => {
    const problems = checkWorkflow(
      broken((w) => (nodeOf(w, "n8n-nodes-base.httpRequest").parameters.url = "http://localhost:3211/x")),
    );
    expect(problems).toEqual([expect.stringContaining("localhost")]);
  });

  test("host.docker.internal", () => {
    const problems = checkWorkflow(
      broken(
        (w) => (nodeOf(w, "n8n-nodes-base.httpRequest").parameters.url = "http://host.docker.internal:3211/x"),
      ),
    );
    expect(problems).toEqual([expect.stringContaining("host.docker.internal")]);
  });

  test(".convex.site", () => {
    const problems = checkWorkflow(
      broken(
        (w) => (nodeOf(w, "n8n-nodes-base.httpRequest").parameters.url = "https://happy-otter-123.convex.site/x"),
      ),
    );
    expect(problems).toEqual([expect.stringContaining(".convex.site")]);
  });

  test("a placeholder that is not one of the three", () => {
    const problems = checkWorkflow(
      broken((w) => (nodeOf(w, "n8n-nodes-base.httpRequest").parameters.note = "__SOMETHING_ELSE__")),
    );
    expect(problems).toEqual([expect.stringContaining("__SOMETHING_ELSE__")]);
  });

  test.each(["lendloopNotify01", "lendloopRemind01"])("%s with no error workflow", (id) => {
    const problems = checkWorkflow(broken((w) => delete w.settings.errorWorkflow, id));
    expect(problems).toEqual([expect.stringContaining("settings.errorWorkflow")]);
  });

  test("an error workflow that names another workflow", () => {
    const problems = checkWorkflow(broken((w) => (w.settings.errorWorkflow = "lendloopRemind01")));
    expect(problems).toEqual([expect.stringContaining("settings.errorWorkflow")]);
  });

  test("the error workflow itself needs no error workflow", () => {
    expect(checkWorkflow(JSON.stringify(cleanWorkflow("lendloopErrors01")))).toEqual([]);
  });

  test("a webhook that does not keep the raw body", () => {
    const problems = checkWorkflow(
      broken((w) => (nodeOf(w, "n8n-nodes-base.webhook").parameters.options = {})),
    );
    expect(problems).toEqual([expect.stringContaining("rawBody")]);
  });

  test("a webhook that does not answer from a Respond node", () => {
    const problems = checkWorkflow(
      broken((w) => (nodeOf(w, "n8n-nodes-base.webhook").parameters.responseMode = "onReceived")),
    );
    expect(problems).toEqual([expect.stringContaining("responseMode")]);
  });

  test("an HTTP request that does not retry", () => {
    const problems = checkWorkflow(
      broken((w) => delete w.nodes.find((n) => n.name === "Send the email").retryOnFail),
    );
    expect(problems).toEqual([expect.stringContaining("retryOnFail")]);
  });
});

describe("what a problem says", () => {
  test("names the node or setting, never the value that was found", () => {
    const text = broken((w) => {
      const params = nodeOf(w, "n8n-nodes-base.httpRequest").parameters;
      params.apiKey = FAKE_RESEND_KEY;
      params.signing = FAKE_HEX;
      params.header = FAKE_BEARER;
      params.note = "mail jo@example.org now";
    });
    const problems = checkWorkflow(text);
    expect(problems).toHaveLength(4);
    const said = problems.join("\n");
    for (const found of [FAKE_RESEND_KEY, FAKE_HEX, FAKE_BEARER, "jo@example.org"]) {
      expect(said).not.toContain(found);
    }
    expect(said).toContain("nodes[2].parameters.apiKey");
  });

  test("lists every problem, one to a line", () => {
    const text = broken((w) => {
      w.id = "someoneElse01";
      w.pinData = { Webhook: [{}] };
      delete w.settings.errorWorkflow;
    });
    const problems = checkWorkflow(text);
    expect(problems.length).toBeGreaterThanOrEqual(2);
    for (const problem of problems) expect(problem).not.toContain("\n");
  });
});

describe("a folder of exports", () => {
  let dir;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "lendloop-exports-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("a folder that does not exist has 0 workflows and no problems", () => {
    expect(checkDirectory(path.join(dir, "missing"))).toEqual({ checked: 0, problems: [] });
  });

  test("an empty folder has 0 workflows and no problems", () => {
    expect(checkDirectory(dir)).toEqual({ checked: 0, problems: [] });
  });

  test("reads the .json files only, and puts the file name in front of each problem", () => {
    writeFileSync(path.join(dir, "good.json"), JSON.stringify(cleanWorkflow()));
    writeFileSync(path.join(dir, "bad.json"), broken((w) => (w.pinData = { Webhook: [{}] }), "lendloopRemind01"));
    writeFileSync(path.join(dir, "notes.md"), "jo@example.org");
    const result = checkDirectory(dir);
    expect(result.checked).toBe(2);
    expect(result.problems).toEqual([expect.stringMatching(/^bad\.json: .*pinData/)]);
  });
});

describe("the command", () => {
  let dir;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "lendloop-exports-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const run = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8" });

  test("prints 0 workflows checked and succeeds for an empty or a missing folder", () => {
    for (const target of [dir, path.join(dir, "missing")]) {
      const result = run(target);
      expect(result.status).toBe(0);
      expect(result.stdout.trim()).toBe("0 workflows checked");
    }
  });

  test("prints how many it checked when all is well", () => {
    writeFileSync(path.join(dir, "notify.json"), JSON.stringify(cleanWorkflow()));
    const result = run(dir);
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe("1 workflow checked");
  });

  test("exits 1 with one line for each problem", () => {
    mkdirSync(path.join(dir, "exports"));
    writeFileSync(
      path.join(dir, "exports", "notify.json"),
      broken((w) => {
        w.pinData = { Webhook: [{}] };
        w.meta.instanceId = "0".repeat(10);
      }),
    );
    const result = run(path.join(dir, "exports"));
    expect(result.status).toBe(1);
    const lines = result.stderr.trim().split("\n");
    expect(lines.filter((line) => line.startsWith("notify.json: "))).toHaveLength(2);
    expect(lines.join("\n")).toContain("2 problems");
  });
});
