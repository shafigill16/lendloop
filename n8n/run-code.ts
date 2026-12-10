import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { renderWorkflow } from "../scripts/automation.mjs";

// What the tests of the n8n workflows stand on. It reads a committed workflow file and runs one of its
// Code nodes the way n8n's task runner does, so a test fails on anything n8n would refuse: the code
// is wrapped in an async function, `require` gives crypto and nothing else, there is no process,
// fetch or URL, `this.helpers.getBinaryDataBuffer` reads the body of a webhook, and the result has to
// be items. It can also evaluate the `={{ }}` expressions of the other nodes and work out the
// request an HTTP node sends, so the tests can check what goes out on the wire.

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const nodeRequire = createRequire(import.meta.url);

export type Json = Record<string, unknown>;

export type Connection = { node: string; type: string; index: number };

export type WorkflowNode = {
  id: string;
  name: string;
  type: string;
  typeVersion: number;
  position: [number, number];
  parameters: Json;
  credentials?: Record<string, { id: string; name: string }>;
  webhookId?: string;
  retryOnFail?: boolean;
  maxTries?: number;
  waitBetweenTries?: number;
  onError?: string;
};

export type Workflow = {
  id: string;
  name: string;
  nodes: WorkflowNode[];
  connections: Record<string, { main: Connection[][] }>;
  settings?: Json;
  pinData?: Json;
};

// The three settings the import fills in, as fake values for the tests. They are made up and end in
// .test, which no real address does.
export const FAKE_SETTINGS = {
  LENDLOOP_API_URL: "http://api.lendloop.test",
  EMAIL_FROM: "LendLoop <notifications@lendloop.test>",
  OPERATOR_EMAIL: "operator@lendloop.test",
} as const;

const resolveFile = (file: string) => (path.isAbsolute(file) ? file : path.resolve(REPO_ROOT, file));

// The workflow as committed, placeholders and all. A relative path is from the root of the repo.
export function readWorkflow(file: string): Workflow {
  return JSON.parse(readFileSync(resolveFile(file), "utf8")) as Workflow;
}

// The workflow with the three placeholders filled in, the way the import does it.
export function loadWorkflow(file: string, settings: Record<string, string> = FAKE_SETTINGS): Workflow {
  return JSON.parse(renderWorkflow(readFileSync(resolveFile(file), "utf8"), settings)) as Workflow;
}

export function findNode(workflow: Workflow, name: string): WorkflowNode {
  const node = workflow.nodes.find((candidate) => candidate.name === name);
  if (node === undefined) throw new Error(`no node named "${name}" in ${workflow.name}`);
  return node;
}

// ---- running a Code node ------------------------------------------------------------------

export type RunInput = {
  // The json of each item that comes into the node.
  items: object[];
  // The bytes of a webhook's body. They are the binary property "data" of the first item.
  binary?: Buffer;
  // The clock, in milliseconds. Date.now() and new Date() read it. The real clock when left out.
  now?: number;
  // The items other nodes produced, for $("Name"). In a for-each node, item i of this node is
  // paired with item i of them.
  upstream?: Record<string, object[]>;
};

// The lines the task runner puts before the code, copied from its source (js-task-runner.js,
// createVmExecutableCode) in the n8nio/runners 3.5.5 image. They freeze the built-in objects and take
// away what the code could use to get out, so the code is tried in the same state. They are a copy, so
// when the runners image is upgraded from 3.5.5, compare them with the runner's source again.
const RUNNER_PRELUDE = [
  "globalThis.global = globalThis",
  "var module = { exports: {} }",
  "Object.getPrototypeOf = () => ({})",
  "Reflect.getPrototypeOf = () => ({})",
  "Object.setPrototypeOf = () => false",
  "Reflect.setPrototypeOf = () => false",
  "delete Error.prepareStackTrace",
  "delete Error.captureStackTrace",
  'Object.defineProperty(Error, "prepareStackTrace", { configurable: false, writable: false, value: undefined })',
  'Object.defineProperty(Error, "captureStackTrace", { configurable: false, writable: false, value: undefined })',
  "Object.defineProperty = () => ({})",
  "Object.defineProperties = () => ({})",
  "[Object, Function, Array, String, Number, Boolean, RegExp, Error, TypeError, RangeError, SyntaxError, ReferenceError, Promise, Symbol, Map, Set, WeakMap, WeakSet, Date, JSON, Math, Reflect, ArrayBuffer, DataView, Int8Array, Uint8Array, Float32Array, Float64Array].forEach((constructor) => { try { Object.freeze(constructor); } catch {} })",
];

// A Date whose clock stands still at `now`. It is installed before the runner's lines freeze Date.
const clockScript = (now: number) =>
  `(() => { const RealDate = Date; class FakeDate extends RealDate { constructor(...args) { if (args.length === 0) { super(${now}); } else { super(...args); } } static now() { return ${now}; } } globalThis.Date = FakeDate; })()`;

// The only module the runners may load (NODE_FUNCTION_ALLOW_BUILTIN in n8n-task-runners.json).
function sandboxRequire(name: string): unknown {
  if (name !== "crypto") {
    throw new Error(`Cannot find module '${name}': the Code node may require only "crypto"`);
  }
  return nodeRequire("crypto");
}

const RESERVED_KEYS = new Set(["json", "binary", "pairedItem", "error", "index"]);
const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

// n8n refuses these in a for-each node before it runs a line (JsCodeValidator.js). The same test,
// down to the way it finds the line.
function refuseAllItemsMethods(code: string): void {
  const method = code.match(/\$input\.(first|last|all|itemMatching)/)?.[1];
  if (method === undefined) return;
  const found = code.split("\n").some((line) => {
    const trimmed = line.trimStart();
    return (
      trimmed.includes(method) &&
      !trimmed.startsWith("//") &&
      !trimmed.startsWith("/*") &&
      !trimmed.startsWith("*")
    );
  });
  if (found) throw new Error(`Can't use .${method}() here: this is only available in 'Run Once for All Items' mode`);
}

function checkTopLevelKeys(item: Json): void {
  const unknown = Object.keys(item).find((key) => !RESERVED_KEYS.has(key));
  if (unknown !== undefined) throw new Error(`Unknown top-level item key: ${unknown}`);
}

// The json of each item the code returned, as n8n reads them: items with a json, or objects that
// become the json of an item.
function itemsFrom(result: unknown): Json[] {
  if (result === null) return [];
  if (typeof result !== "object" || result === undefined) {
    throw new Error("Code doesn't return items properly: return an array of objects");
  }
  const list = Array.isArray(result) ? result : [result];
  if (list.some((item) => !isObject(item))) {
    throw new Error("Code doesn't return items properly: return an array of objects");
  }
  const objects = list as Json[];
  if (objects.some((item) => Object.keys(item).some((key) => RESERVED_KEYS.has(key)))) {
    objects.forEach(checkTopLevelKeys);
  }
  return objects.map((item) => {
    const json = "json" in item ? item.json : item;
    if (!isObject(json)) throw new Error("A 'json' property isn't an object");
    return json;
  });
}

// A copy that has been through JSON, as everything is that goes between n8n and its task runner: no
// undefined, no dates, and no objects of another realm to confuse a test's comparison.
function detach<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

const messageOf = (error: unknown): string =>
  typeof error === "object" && error !== null && "message" in error
    ? String((error as { message: unknown }).message)
    : String(error);

// $("Name"): the items another node made. `index` is the item the code is running for, which is the
// one `.item` gives.
function nodeAccessor(nodes: Record<string, object[]>, index: number) {
  return (name: string) => {
    const there = nodes[name];
    if (there === undefined) throw new Error(`Referenced node '${name}' doesn't exist`);
    const wrap = (json: object | undefined) => (json === undefined ? undefined : { json: detach(json) });
    return {
      first: () => wrap(there[0]),
      last: () => wrap(there[there.length - 1]),
      all: () => there.map((json) => wrap(json)),
      get item() {
        return wrap(there[index]);
      },
      isExecuted: true,
    };
  };
}

// The runner makes every console method do nothing but log, which it sends on to the editor.
const CONSOLE_METHODS = ["log", "warn", "error", "info", "debug", "trace", "dir", "table", "time", "timeEnd"];
const quietConsole = Object.fromEntries(CONSOLE_METHODS.map((name) => [name, () => undefined]));

export async function runCode(file: string, nodeName: string, input: RunInput): Promise<Json[]> {
  const node = findNode(loadWorkflow(file), nodeName);
  if (node.type !== "n8n-nodes-base.code") throw new Error(`"${nodeName}" is not a Code node`);
  const { mode = "runOnceForAllItems", language = "javaScript", jsCode } = node.parameters;
  if (language !== "javaScript") throw new Error(`"${nodeName}" is not JavaScript`);
  if (typeof jsCode !== "string") throw new Error(`"${nodeName}" has no code`);
  if (mode !== "runOnceForAllItems" && mode !== "runOnceForEachItem") {
    throw new Error(`"${nodeName}" has a mode n8n does not know: ${String(mode)}`);
  }

  const items = input.items.map((json, index) => ({
    json: detach(json),
    pairedItem: { item: index },
    ...(index === 0 && input.binary !== undefined
      ? {
          binary: {
            data: { data: input.binary.toString("base64"), mimeType: "application/json" },
          },
        }
      : {}),
  }));
  const upstream = input.upstream ?? {};

  const getBinaryDataBuffer = async (itemIndex: number, propertyName: string): Promise<Buffer> => {
    const data = (items[itemIndex] as { binary?: Record<string, { data: string }> } | undefined)?.binary?.[
      propertyName
    ];
    if (data === undefined) {
      throw new Error(
        `This operation expects the node's input data to contain a binary file '${propertyName}', but none was found [item ${itemIndex}]`,
      );
    }
    return Buffer.from(data.data, "base64");
  };

  async function run(index: number): Promise<unknown> {
    const context = vm.createContext({
      require: sandboxRequire,
      console: quietConsole,
      Buffer,
      setTimeout,
      setInterval,
      setImmediate,
      clearTimeout,
      clearInterval,
      clearImmediate,
      btoa,
      atob,
      TextDecoder,
      TextEncoder,
      helpers: { getBinaryDataBuffer },
      $: nodeAccessor(upstream, index),
      $json: items[index]?.json,
      $input: {
        all: () => items,
        first: () => items[0],
        last: () => items[items.length - 1],
        item: items[index],
      },
      ...(mode === "runOnceForAllItems" ? { items } : { item: items[index] }),
    });
    if (input.now !== undefined) vm.runInContext(clockScript(input.now), context);
    const script = [
      ...RUNNER_PRELUDE,
      `module.exports = async function VmCodeWrapper() {${jsCode}\n}()`,
    ].join("; ");
    try {
      return await (vm.runInContext(script, context, { timeout: 5000 }) as Promise<unknown>);
    } catch (error) {
      throw new Error(messageOf(error));
    }
  }

  if (mode === "runOnceForAllItems") {
    return detach(itemsFrom(await run(0)));
  }

  refuseAllItemsMethods(jsCode);
  const out: Json[] = [];
  for (let index = 0; index < items.length; index++) {
    const result = await run(index);
    if (result === null) continue;
    if (Array.isArray(result)) {
      throw new Error("Code doesn't return a single object: use 'Run Once for All Items' to return several");
    }
    out.push(...itemsFrom(result));
  }
  return detach(out);
}

// ---- the expressions of the other nodes ---------------------------------------------------

export type Scope = {
  // $json: the json of the item the node is running for.
  json?: unknown;
  // The items other nodes made, for $("Name"). The first item stands in for the matching one.
  nodes?: Record<string, object[]>;
};

// A parameter as n8n reads it. Without a leading "=" it is a fixed value. With one it is text with
// {{ }} in it: a single {{ }} and nothing else is the value of the expression, whatever its type, and
// anything else is a string. The end of an expression is the first "}}", which is stricter than n8n,
// so an expression that works here works there.
export function evaluateExpression(parameter: string, scope: Scope = {}): unknown {
  if (!parameter.startsWith("=")) return parameter;
  const template = parameter.slice(1);
  const nodes = scope.nodes ?? {};

  const evaluate = (code: string): unknown => {
    const value: unknown = vm.runInNewContext(
      `(${code}\n)`,
      { $json: scope.json === undefined ? undefined : detach(scope.json), $: nodeAccessor(nodes, 0) },
      { timeout: 1000 },
    );
    return typeof value === "object" && value !== null ? detach(value) : value;
  };

  const parts: Array<{ text: string } | { code: string }> = [];
  let from = 0;
  for (const match of template.matchAll(/\{\{([\s\S]*?)\}\}/g)) {
    const at = match.index ?? 0;
    if (at > from) parts.push({ text: template.slice(from, at) });
    parts.push({ code: match[1] });
    from = at + match[0].length;
  }
  if (from < template.length) parts.push({ text: template.slice(from) });

  if (parts.length === 1 && "code" in parts[0]) return evaluate(parts[0].code);
  return parts.map((part) => ("text" in part ? part.text : String(evaluate(part.code)))).join("");
}

// ---- the other nodes, as far as the tests need them ---------------------------------------

export type Request = {
  method: string;
  url: string;
  // Header names in lower case, as n8n sends them. The credential's own header is not here.
  headers: Record<string, string>;
  body: string | undefined;
};

// The request an HTTP Request node makes for an item: the method, the address, the headers it adds
// and the body as it goes out. A JSON body is read and written again, as n8n does, so what is
// returned is what the receiver gets.
export function describeRequest(node: WorkflowNode, scope: Scope): Request {
  const p = node.parameters;
  const text = (value: unknown) => String(evaluateExpression(String(value), scope));
  const request: Request = {
    method: typeof p.method === "string" ? p.method : "GET",
    url: text(p.url),
    headers: {},
    body: undefined,
  };

  if (p.sendHeaders === true) {
    const rows = (p.headerParameters as { parameters?: Array<{ name: string; value: string }> } | undefined)
      ?.parameters;
    for (const { name, value } of rows ?? []) request.headers[name.toLowerCase()] = text(value);
  }

  if (p.sendBody === true) {
    const contentType = p.contentType ?? "json";
    if (contentType === "raw") {
      request.body = text(p.body);
      request.headers["content-type"] = String(p.rawContentType);
    } else if (contentType === "json" && p.specifyBody === "json") {
      const value = evaluateExpression(String(p.jsonBody), scope);
      request.body = JSON.stringify(typeof value === "string" ? JSON.parse(value) : value);
      request.headers["content-type"] = "application/json";
    } else {
      throw new Error(`describeRequest does not know the body of ${node.name}`);
    }
  }
  return request;
}

// What the Crypto node does for an HMAC: the item with the hash of its `value` added under
// `dataPropertyName`. `secrets` holds the secret of each credential, by the credential's id.
export function runCrypto(node: WorkflowNode, json: Json, secrets: Record<string, string>): Json {
  const p = node.parameters;
  if (node.type !== "n8n-nodes-base.crypto" || p.action !== "hmac") {
    throw new Error(`${node.name} is not a Crypto node set to HMAC`);
  }
  const credential = node.credentials?.crypto;
  const secret = credential === undefined ? undefined : secrets[credential.id];
  if (secret === undefined) throw new Error(`${node.name} has no credential this test has a secret for`);
  const encoding = p.encoding === "base64" ? "base64" : "hex";
  const value = evaluateExpression(String(p.value), { json });
  const digest = createHmac(String(p.type), secret).update(String(value)).digest(encoding);
  return { ...json, [String(p.dataPropertyName)]: digest };
}
