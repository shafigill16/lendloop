// Checks the n8n workflows that are committed in n8n/workflows. They are exported from the n8n
// editor, which puts things in a file that must not be in git: pinned test data, the id of the
// instance, the address a test went to. This reads each file and says what is wrong, one line to a
// problem.
//
//   node scripts/check-n8n-exports.mjs [folder]      (the folder is n8n/workflows by default)
//
// It never prints what it found, only where: a problem names the setting or node and says what
// kind of thing is there, so a secret that slipped in does not get into the log of the check.

import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CREDENTIAL_IDS, WORKFLOW_IDS, WORKFLOW_TOKENS, isEntryPoint } from "./automation.mjs";

const DEFAULT_FOLDER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "n8n", "workflows");

const ALLOWED_WORKFLOW_IDS = Object.values(WORKFLOW_IDS);
const ALLOWED_CREDENTIAL_IDS = Object.values(CREDENTIAL_IDS);

// The two workflows that send things report a run that went wrong to the third.
const NEEDS_ERROR_WORKFLOW = [WORKFLOW_IDS.notify, WORKFLOW_IDS.remind];

// What must not appear in any text of a workflow, and what to call it when it does.
const FORBIDDEN_TEXT = [
  // A key follows a quote, an equals sign, a space or "Bearer ", never a letter or a digit, so those
  // are kept out in front of it: words such as `more_reminder_notifications` hold re_ and are not keys.
  [/(?<![A-Za-z0-9])re_[A-Za-z0-9_]{16,}/, "looks like a Resend API key"],
  [/[0-9a-f]{64}/i, "holds a run of 64 hex characters, which is the shape of a signing secret"],
  [/Bearer [A-Za-z0-9._~+/=-]{16,}/i, "holds a Bearer token"],
  [/-----BEGIN/, "holds a private key"],
  // A real address: letters, an @, then a domain with a dot. An n8n expression such as
  // `{{ $json.recipient.email }}` has no @ and is not one.
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/, "holds an email address"],
  [/localhost/i, 'holds "localhost", which is where this PC is, not where production is'],
  [/host\.docker\.internal/i, 'holds "host.docker.internal", which only means something on this PC'],
  [/\.convex\.site/i, 'holds ".convex.site", the address of one deployment'],
];

const isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

const isEmpty = (value) => {
  if (value === undefined || value === null) return true;
  if (Array.isArray(value)) return value.length === 0;
  if (isObject(value)) return Object.keys(value).length === 0;
  return false;
};

// `nodes[2].parameters.url`: where in the file a value is, for a message.
const child = (where, key) =>
  typeof key === "number" ? `${where}[${key}]` : /^[A-Za-z_$][\w$]*$/.test(key) ? `${where}.${key}` : `${where}[${JSON.stringify(key)}]`;

function eachString(value, where, visit) {
  if (typeof value === "string") visit(value, where);
  else if (Array.isArray(value)) value.forEach((item, i) => eachString(item, child(where, i), visit));
  else if (isObject(value)) for (const [key, item] of Object.entries(value)) eachString(item, child(where, key), visit);
}

// The problems in one workflow file, as the text of it. An empty list means it is fine. Each
// problem is one line.
export function checkWorkflow(text) {
  let workflow;
  try {
    workflow = JSON.parse(text);
  } catch {
    return ["is not valid JSON"];
  }
  if (!isObject(workflow)) return ["is not one workflow: the file should hold one JSON object"];

  const problems = [];

  if (!ALLOWED_WORKFLOW_IDS.includes(workflow.id)) {
    problems.push(`id must be one of ${ALLOWED_WORKFLOW_IDS.join(", ")}`);
  }
  if (!isEmpty(workflow.pinData)) {
    problems.push("pinData is not empty: pinned test data must not be committed");
  }
  if (isObject(workflow.meta) && workflow.meta.instanceId !== undefined) {
    problems.push("meta.instanceId is set: it names the n8n instance the file came from");
  }
  if (NEEDS_ERROR_WORKFLOW.includes(workflow.id) && workflow.settings?.errorWorkflow !== WORKFLOW_IDS.errors) {
    problems.push(`settings.errorWorkflow must be ${WORKFLOW_IDS.errors}`);
  }

  const nodes = Array.isArray(workflow.nodes) ? workflow.nodes : [];
  nodes.forEach((node, i) => {
    if (!isObject(node)) return;
    const at = `nodes[${i}] ${JSON.stringify(String(node.name ?? ""))}`;

    for (const [kind, credential] of Object.entries(isObject(node.credentials) ? node.credentials : {})) {
      const where = `nodes[${i}].credentials.${kind}`;
      if (!isObject(credential) || typeof credential.id !== "string") {
        problems.push(`${where}: the credential has no id`);
      } else if (!ALLOWED_CREDENTIAL_IDS.includes(credential.id)) {
        problems.push(`${where}: the credential id must be one of ${ALLOWED_CREDENTIAL_IDS.join(", ")}`);
      }
    }

    if (node.type === "n8n-nodes-base.webhook") {
      if (node.parameters?.options?.rawBody !== true) {
        problems.push(`${at}: parameters.options.rawBody must be true, because the signature covers the body as sent`);
      }
      if (node.parameters?.responseMode !== "responseNode") {
        problems.push(`${at}: parameters.responseMode must be "responseNode"`);
      }
    }
    if (node.type === "n8n-nodes-base.httpRequest" && node.retryOnFail !== true) {
      problems.push(`${at}: retryOnFail must be true`);
    }
  });

  eachString(workflow, "", (value, where) => {
    const place = where.replace(/^\./, "");
    for (const [pattern, what] of FORBIDDEN_TEXT) {
      if (pattern.test(value)) problems.push(`${place}: ${what}`);
    }
    for (const [, name] of value.matchAll(/__([A-Z][A-Z0-9_]*)__/g)) {
      if (!WORKFLOW_TOKENS.includes(name)) {
        problems.push(`${place}: holds __${name}__, which is not one of ${WORKFLOW_TOKENS.map((t) => `__${t}__`).join(", ")}`);
      }
    }
  });

  return problems;
}

// Checks every .json file in a folder. A folder that is not there has nothing in it.
export function checkDirectory(folder) {
  if (!existsSync(folder)) return { checked: 0, problems: [] };
  const files = readdirSync(folder)
    .filter((name) => name.endsWith(".json"))
    .sort();
  const problems = [];
  for (const file of files) {
    for (const problem of checkWorkflow(readFileSync(path.join(folder, file), "utf8"))) {
      problems.push(`${file}: ${problem}`);
    }
  }
  return { checked: files.length, problems };
}

const plural = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`;

function main(args) {
  const { checked, problems } = checkDirectory(args[0] ? path.resolve(args[0]) : DEFAULT_FOLDER);
  const summary = `${plural(checked, "workflow")} checked`;
  if (problems.length === 0) {
    console.log(summary);
    return 0;
  }
  for (const problem of problems) console.error(problem);
  console.error(`${summary}, ${plural(problems.length, "problem")}`);
  return 1;
}

if (isEntryPoint(import.meta.url)) process.exitCode = main(process.argv.slice(2));
