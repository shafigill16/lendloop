import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
  FAKE_SETTINGS,
  evaluateExpression,
  runCode,
  type Workflow,
} from "./run-code";

// The harness stands in for n8n's Code node in the tests of the workflows, so what it lets through has
// to match what n8n lets through. These tests run it against small workflows made here.

let folder: string;

beforeAll(() => {
  folder = mkdtempSync(path.join(tmpdir(), "lendloop-run-code-"));
});
afterAll(() => {
  rmSync(folder, { recursive: true, force: true });
});

// A workflow file with one Code node, which is what each test needs.
function codeFile(
  jsCode: string,
  mode: "runOnceForAllItems" | "runOnceForEachItem" = "runOnceForAllItems",
): string {
  const workflow: Partial<Workflow> = {
    id: "lendloopNotify01",
    name: "Test",
    nodes: [
      {
        id: "1",
        name: "Code",
        type: "n8n-nodes-base.code",
        typeVersion: 2,
        position: [0, 0],
        parameters: { mode, language: "javaScript", jsCode },
      },
    ],
    connections: {},
  };
  const file = path.join(folder, `${Math.random().toString(36).slice(2)}.json`);
  writeFileSync(file, JSON.stringify(workflow));
  return file;
}

describe("runCode, run once for all items", () => {
  test("gives $input.all() as items with a json each, and returns the json of what the code returns", async () => {
    const file = codeFile(
      "return $input.all().map((item) => ({ json: { doubled: item.json.n * 2 } }));",
    );
    expect(await runCode(file, "Code", { items: [{ n: 1 }, { n: 2 }] })).toEqual([
      { doubled: 2 },
      { doubled: 4 },
    ]);
  });

  test("wraps an object that is not an item the way n8n does, and sends no undefined", async () => {
    const file = codeFile("return [{ a: 1, b: undefined }];");
    const [item] = await runCode(file, "Code", { items: [{}] });
    expect(item).toStrictEqual({ a: 1 });
  });

  test("a result that is not items, or none at all, is an error", async () => {
    await expect(runCode(codeFile("return 5;"), "Code", { items: [{}] })).rejects.toThrow(
      /items properly/,
    );
    await expect(runCode(codeFile("const x = 1;"), "Code", { items: [{}] })).rejects.toThrow(
      /items properly/,
    );
    // null is how n8n reads "no output".
    expect(await runCode(codeFile("return null;"), "Code", { items: [{}] })).toEqual([]);
  });

  test("an error thrown by the code comes out with its message", async () => {
    await expect(
      runCode(codeFile('throw new Error("it broke");'), "Code", { items: [{}] }),
    ).rejects.toThrow("it broke");
  });
});

describe("runCode, run once for each item", () => {
  test("runs the code once per item with $json, and drops an item for which it returns null", async () => {
    const file = codeFile(
      "return $json.keep ? { json: { n: $json.n + 1 } } : null;",
      "runOnceForEachItem",
    );
    expect(
      await runCode(file, "Code", {
        items: [
          { n: 1, keep: true },
          { n: 2, keep: false },
          { n: 3, keep: true },
        ],
      }),
    ).toEqual([{ n: 2 }, { n: 4 }]);
  });

  test("a flat object is the json of the item", async () => {
    const file = codeFile("return { fine: true };", "runOnceForEachItem");
    expect(await runCode(file, "Code", { items: [{}] })).toEqual([{ fine: true }]);
  });

  test("an array is an error, as n8n says it is", async () => {
    const file = codeFile("return [{ json: {} }];", "runOnceForEachItem");
    await expect(runCode(file, "Code", { items: [{}] })).rejects.toThrow(/single object/);
  });

  test("$input.all() is refused here before anything runs, as n8n refuses it", async () => {
    const file = codeFile("return { json: { n: $input.all().length } };", "runOnceForEachItem");
    await expect(runCode(file, "Code", { items: [{}] })).rejects.toThrow(
      /Can't use \.all\(\) here/,
    );
  });
});

describe("the sandbox", () => {
  test("lets the code require crypto and nothing else", async () => {
    const ok = codeFile(
      'const crypto = require("crypto"); return [{ json: { hex: crypto.createHash("sha256").update("a").digest("hex").length } }];',
    );
    expect(await runCode(ok, "Code", { items: [{}] })).toEqual([{ hex: 64 }]);
    for (const name of ["fs", "node:crypto", "child_process", "https"]) {
      await expect(
        runCode(codeFile(`require("${name}"); return [{ json: {} }];`), "Code", { items: [{}] }),
      ).rejects.toThrow(/not allowed|Cannot find module/i);
    }
  });

  test("has no process, fetch, URL or env, as the runner has none", async () => {
    const file = codeFile(
      "return [{ json: { process: typeof process, fetch: typeof fetch, url: typeof URL, env: typeof $env } }];",
    );
    expect(await runCode(file, "Code", { items: [{}] })).toEqual([
      { process: "undefined", fetch: "undefined", url: "undefined", env: "undefined" },
    ]);
  });

  test("reads the body bytes through this.helpers.getBinaryDataBuffer, and throws as n8n does when there is none", async () => {
    const read = codeFile(
      'const bytes = await this.helpers.getBinaryDataBuffer(0, "data"); return [{ json: { text: bytes.toString("utf8"), keys: Object.keys($input.first().binary) } }];',
    );
    expect(
      await runCode(read, "Code", { items: [{}], binary: Buffer.from("Café ü", "utf8") }),
    ).toEqual([{ text: "Café ü", keys: ["data"] }]);
    await expect(runCode(read, "Code", { items: [{}] })).rejects.toThrow(/binary file 'data'/);
  });

  test("reads the clock it is given, for Date.now() and new Date()", async () => {
    const file = codeFile(
      "return [{ json: { now: Date.now(), iso: new Date().toISOString(), fixed: new Date(0).toISOString() } }];",
    );
    expect(await runCode(file, "Code", { items: [{}], now: 1796860800_000 })).toEqual([
      { now: 1796860800_000, iso: "2026-12-10T00:00:00.000Z", fixed: "1970-01-01T00:00:00.000Z" },
    ]);
  });

  test("fills in the three settings with obviously fake values before running", async () => {
    const file = codeFile(
      'return [{ json: { from: "__EMAIL_FROM__", operator: "__OPERATOR_EMAIL__", api: "__LENDLOOP_API_URL__" } }];',
    );
    expect(await runCode(file, "Code", { items: [{}] })).toEqual([
      {
        from: FAKE_SETTINGS.EMAIL_FROM,
        operator: FAKE_SETTINGS.OPERATOR_EMAIL,
        api: FAKE_SETTINGS.LENDLOOP_API_URL,
      },
    ]);
    expect(FAKE_SETTINGS.EMAIL_FROM).toMatch(/lendloop\.test>$/);
    expect(FAKE_SETTINGS.OPERATOR_EMAIL).toMatch(/@lendloop\.test$/);
  });

  test("reads another node's items with $(), the matching one for each item", async () => {
    const each = codeFile(
      'return { json: { first: $("Other").first().json.v, mine: $("Other").item.json.v } };',
      "runOnceForEachItem",
    );
    expect(
      await runCode(each, "Code", {
        items: [{}, {}],
        upstream: { Other: [{ v: "a" }, { v: "b" }] },
      }),
    ).toEqual([
      { first: "a", mine: "a" },
      { first: "a", mine: "b" },
    ]);
    await expect(
      runCode(codeFile('return [{ json: $("Nope").first().json }];'), "Code", { items: [{}] }),
    ).rejects.toThrow(/Nope/);
  });

  test("says which node or file is missing", async () => {
    await expect(runCode(codeFile("return [];"), "Other", { items: [{}] })).rejects.toThrow(
      /no node named "Other"/,
    );
  });
});

describe("evaluateExpression", () => {
  test("a value without = in front is a fixed value", () => {
    expect(evaluateExpression("https://example.test/x", {})).toBe("https://example.test/x");
  });

  test("a single {{ }} is the value itself, whatever its type", () => {
    expect(evaluateExpression("={{ $json.n }}", { json: { n: 5 } })).toBe(5);
    expect(evaluateExpression("={{ $json.ok }}", { json: { ok: true } })).toBe(true);
  });

  test("text around {{ }} makes a string", () => {
    expect(evaluateExpression("=v1={{ $json.hex }}!", { json: { hex: "ab" } })).toBe("v1=ab!");
    expect(evaluateExpression("={{ 'v1=' + $json.hex }}", { json: { hex: "ab" } })).toBe("v1=ab");
  });

  test("reads another node with $()", () => {
    expect(
      evaluateExpression("={{ $('Other').first().json.v }}", {
        json: {},
        nodes: { Other: [{ v: 7 }] },
      }),
    ).toBe(7);
  });

  test("builds JSON with JSON.stringify", () => {
    expect(
      evaluateExpression("={{ JSON.stringify({ a: $json.a, b: [$json.b] }) }}", {
        json: { a: 1, b: "x" },
      }),
    ).toBe('{"a":1,"b":["x"]}');
  });

  test("an expression that cannot be evaluated is an error", () => {
    expect(() => evaluateExpression("={{ $json.missing.deeper }}", { json: {} })).toThrow();
  });
});
