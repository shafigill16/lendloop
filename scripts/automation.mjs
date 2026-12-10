// Sets up the link between this app's Convex backend and n8n, which runs in Docker on this PC.
//
//   node scripts/automation.mjs init                       write n8n/.env with fresh secrets
//   node scripts/automation.mjs n8n [--credentials-only]   put the credentials and the workflows into n8n
//   node scripts/automation.mjs convex [--inbound-only]    set the environment variables on Convex
//   node scripts/automation.mjs rotate                     new signing secrets: the n8n credentials, then convex
//
// Every command prints the names of what it set and never a value. The secrets live in n8n/.env,
// which git ignores. They go to n8n as encrypted credentials and to Convex as environment
// variables, and nowhere else: not on a command line (they travel on stdin or in a file that is
// deleted straight after) and not in any message, including an error. Standard library only.

import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const N8N_DIR = path.join(REPO_ROOT, "n8n");
const ENV_PATH = path.join(N8N_DIR, ".env");
const ENV_EXAMPLE_PATH = path.join(N8N_DIR, ".env.example");
const WORKFLOWS_DIR = path.join(N8N_DIR, "workflows");
// What `npx convex` runs. It is started through node, because a .cmd shim on Windows cannot be
// started without a shell, and a shell is what keeps arguments from arriving as they were written.
const CONVEX_CLI = path.join(REPO_ROOT, "node_modules", "convex", "bin", "main.js");

// The five values `init` makes up. The last two are the signing secrets, one for each direction.
export const SECRET_KEYS = [
  "POSTGRES_PASSWORD",
  "N8N_ENCRYPTION_KEY",
  "N8N_RUNNERS_AUTH_TOKEN",
  "LENDLOOP_TO_N8N_SECRET",
  "N8N_TO_LENDLOOP_SECRET",
];
const TO_N8N_SECRET = "LENDLOOP_TO_N8N_SECRET"; // Convex signs with it, n8n checks
const TO_LENDLOOP_SECRET = "N8N_TO_LENDLOOP_SECRET"; // n8n signs with it, Convex checks
const SIGNING_SECRETS = [TO_N8N_SECRET, TO_LENDLOOP_SECRET];

// The ids the workflows and credentials have in n8n, which the exported files refer to.
export const WORKFLOW_IDS = {
  errors: "lendloopErrors01",
  notify: "lendloopNotify01",
  remind: "lendloopRemind01",
};
export const CREDENTIAL_IDS = {
  inboundSigning: "lendloopInSign01",
  outboundSigning: "lendloopOutSig01",
  resend: "lendloopResend01",
};
// The error workflow goes first, because the other two name it.
const WORKFLOW_ORDER = [WORKFLOW_IDS.errors, WORKFLOW_IDS.notify, WORKFLOW_IDS.remind];

// The settings that differ between this PC and production. The committed workflows hold them as
// __NAME__ and the import fills them in.
export const WORKFLOW_TOKENS = ["LENDLOOP_API_URL", "EMAIL_FROM", "OPERATOR_EMAIL"];

const plural = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`;
const isHexSecret = (value) => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
const isBlank = (value) => typeof value !== "string" || value.trim() === "";

// True when this file is the one node was started with, and false when something imports it.
export function isEntryPoint(moduleUrl) {
  try {
    return realpathSync.native(process.argv[1]) === realpathSync.native(fileURLToPath(moduleUrl));
  } catch {
    return false;
  }
}

// ---- secrets and the .env file ---------------------------------------------------------------

// 32 random bytes as 64 lowercase hex digits. Lowercase matters: Convex treats a signing secret
// that is anything else as not set.
export function newSecret() {
  return randomBytes(32).toString("hex");
}

// The values in an .env file, read the way Docker Compose reads it: KEY=VALUE lines, comments
// from # and quotes round a value.
export function parseEnv(text) {
  const values = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const equals = line.indexOf("=");
    if (equals < 1) continue;
    values[line.slice(0, equals).trim()] = unquote(line.slice(equals + 1).trim());
  }
  return values;
}

function unquote(value) {
  const quote = value[0];
  if (quote === '"' || quote === "'") {
    const end = value.indexOf(quote, 1);
    if (end > 0) return value.slice(1, end);
  }
  const comment = value.search(/\s#/);
  return (comment === -1 ? value : value.slice(0, comment)).trim();
}

// The template with each named value filled in. Comments, blank lines, order and line endings stay
// as they were. A name the template has no line for is an error: it would otherwise be dropped
// without a word.
export function renderEnv(template, values) {
  const unplaced = new Set(Object.keys(values));
  for (const [name, value] of Object.entries(values)) {
    if (/[\r\n]/.test(value)) throw new Error(`the value for ${name} has a line break in it`);
  }
  const lines = template.split("\n").map((line) => {
    const name = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=/)?.[1];
    if (name === undefined || !Object.hasOwn(values, name)) return line;
    unplaced.delete(name);
    return `${name}=${values[name]}${line.endsWith("\r") ? "\r" : ""}`;
  });
  if (unplaced.size > 0) throw new Error(`there is no line for ${[...unplaced].join(", ")} to fill in`);
  return lines.join("\n");
}

// `init`: n8n/.env from the example, with the five secrets made up. Returns their names. It never
// overwrites a file that is there.
export function initEnv({ examplePath = ENV_EXAMPLE_PATH, envPath = ENV_PATH } = {}) {
  const values = Object.fromEntries(SECRET_KEYS.map((name) => [name, newSecret()]));
  const text = renderEnv(readFileSync(examplePath, "utf8"), values);
  try {
    writeFileSync(envPath, text, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if (error.code === "EEXIST") {
      throw new Error(
        "n8n/.env already exists, so init leaves it alone. Every credential n8n stores is encrypted with the key in it: " +
          "delete the file only together with n8n's volumes (docker compose down -v).",
      );
    }
    throw error;
  }
  return SECRET_KEYS;
}

// `rotate`: the .env text with new signing secrets and nothing else changed.
export function rotateSigningSecrets(envText) {
  const values = Object.fromEntries(SIGNING_SECRETS.map((name) => [name, newSecret()]));
  return renderEnv(envText, values);
}

// The text with every secret in it replaced by ***. The longest secret goes first, so that one which
// holds another is hidden whole and not left in pieces by the shorter one.
export function redact(text, secrets) {
  const hidden = secrets
    .filter((secret) => typeof secret === "string" && secret !== "")
    .sort((a, b) => b.length - a.length);
  let out = text;
  for (const secret of hidden) out = out.split(secret).join("***");
  return out;
}

// ---- the workflows ---------------------------------------------------------------------------

// A workflow file with each __NAME__ in it replaced by its setting. A value is written as it would
// be inside a JSON string, so a quote or a backslash in it cannot break the file. It is an error
// for the file to hold a placeholder this does not know, for a setting to be empty, or for a
// placeholder to be left after the values are in.
export function renderWorkflow(json, config) {
  const out = json.replace(/__([A-Z][A-Z0-9_]*)__/g, (token, name) => {
    if (!WORKFLOW_TOKENS.includes(name)) throw new Error(`unknown placeholder ${token}`);
    const value = config[name];
    if (isBlank(value)) throw new Error(`empty value for ${token}`);
    return JSON.stringify(value).slice(1, -1);
  });
  const left = out.match(/__[A-Z][A-Z0-9_]*__/);
  if (left) throw new Error(`placeholder left over after filling in: ${left[0]}`);
  return out;
}

// The settings the workflow files are filled in with, from the values in n8n/.env. The address of the
// API is put in front of other addresses ("<it>/automation/results"), so the spaces and the slashes at
// its end are taken off: left on, the slash would give two, and a 404 from every call the workflows
// make. The other two are left as they are, and `runN8n` refuses the ones that cannot be used.
export function workflowSettings(env) {
  const settings = Object.fromEntries(WORKFLOW_TOKENS.map((name) => [name, env[name]]));
  if (typeof settings.LENDLOOP_API_URL === "string") {
    settings.LENDLOOP_API_URL = settings.LENDLOOP_API_URL.trim().replace(/\/+$/, "");
  }
  return settings;
}

// The workflow files, filled in for this PC, in the order to import them. Reads and checks all of
// them before anything is sent to n8n, so a bad one stops the whole thing with n8n untouched.
function loadWorkflows(folder, config) {
  if (!existsSync(folder)) return [];
  const loaded = readdirSync(folder)
    .filter((file) => file.endsWith(".json"))
    .sort()
    .map((file) => {
      const text = readFileSync(path.join(folder, file), "utf8");
      let id;
      try {
        id = JSON.parse(text).id;
      } catch {
        throw new Error(`${file}: not valid JSON`);
      }
      if (typeof id !== "string" || id === "") throw new Error(`${file}: the workflow has no id`);
      try {
        return { file, id, json: renderWorkflow(text, config) };
      } catch (error) {
        throw new Error(`${file}: ${error.message}`);
      }
    });
  const rank = (id) => (WORKFLOW_ORDER.includes(id) ? WORKFLOW_ORDER.indexOf(id) : WORKFLOW_ORDER.length);
  return loaded.sort((a, b) => rank(a.id) - rank(b.id));
}

// ---- the credentials in n8n ------------------------------------------------------------------

// What `n8n import:credentials` is given: plain objects, which n8n encrypts with the instance key as
// it stores them. The two signing credentials are written each time, so a rotated secret replaces
// the old one. Resend API is left out once it exists, because the key in it is one that the
// operator pasted into the editor and this script does not have.
export function credentialRecords(env, { resendExists }) {
  const records = [
    {
      id: CREDENTIAL_IDS.inboundSigning,
      name: "LendLoop inbound signing",
      type: "crypto",
      data: { hmacSecret: env[TO_N8N_SECRET] },
    },
    {
      id: CREDENTIAL_IDS.outboundSigning,
      name: "LendLoop outbound signing",
      type: "crypto",
      data: { hmacSecret: env[TO_LENDLOOP_SECRET] },
    },
  ];
  if (!resendExists) {
    records.push({ id: CREDENTIAL_IDS.resend, name: "Resend API", type: "httpBearerAuth", data: { token: "" } });
  }
  return records;
}

// ---- Convex ----------------------------------------------------------------------------------

// The variables to set on the Convex deployment, in the order to set them. The secret that n8n
// signs with goes first, so Convex can accept n8n's calls before anything else is switched on. The
// one Convex signs with goes last: Convex only starts sending once all four are there.
// `inboundOnly` sets just the first, so Convex accepts n8n's calls and sends nothing.
export function convexSettings(env, { inboundOnly }) {
  const secret = (name) => {
    if (!isHexSecret(env[name])) throw new Error(`${name} in n8n/.env must be exactly 64 lowercase hex characters`);
    return [name, env[name]];
  };
  const setting = (name) => {
    if (isBlank(env[name])) throw new Error(`${name} in n8n/.env is empty`);
    return [name, env[name].trim()];
  };
  if (inboundOnly) return [secret(TO_LENDLOOP_SECRET)];
  return [secret(TO_LENDLOOP_SECRET), setting("N8N_WEBHOOK_BASE_URL"), setting("APP_URL"), secret(TO_N8N_SECRET)];
}

export function runConvex({ env, inboundOnly = false, setVariable, log = console.log }) {
  const settings = convexSettings(env, { inboundOnly });
  for (const [name, value] of settings) {
    setVariable(name, value);
    log(`Set ${name} on the Convex deployment`);
  }
}

// ---- n8n -------------------------------------------------------------------------------------

const removeFolderNow = (folder) => rmSync(folder, { recursive: true, force: true });

// Copies `content` into the n8n container as a file, calls `work` with the file's path in there, and
// then deletes the file on both sides, whether `work` succeeded or not. The copy on this PC is in the
// system's temp folder, so nothing that carries a secret or the operator's address stays in the
// project. `removeFolder` deletes that folder; it is a parameter so a test can make it fail.
//
// Each copy is deleted in a try of its own, so that neither delete can stop the other or hide the
// first failure. A copy that cannot be deleted is not passed over: the one in the container holds
// the secrets in plain text and stays in the container's writable layer through a stop and a start.
// So it is reported, with the command that deletes it. When `work` failed, its error stays the
// main message and the note follows it. When `work` went fine, the note is the error.
export function withFileInContainer(compose, name, content, work, { removeFolder = removeFolderNow } = {}) {
  const folder = mkdtempSync(path.join(tmpdir(), "lendloop-n8n-"));
  const hostFile = path.join(folder, name);
  const containerFile = `/tmp/lendloop-${randomBytes(6).toString("hex")}-${name}`;
  let result;
  let failure = null;
  try {
    writeFileSync(hostFile, content, { mode: 0o600 });
    compose(["cp", hostFile, `n8n:${containerFile}`]);
    result = work(containerFile);
  } catch (error) {
    failure = error instanceof Error ? error : new Error(String(error));
  }

  const left = [];
  try {
    // docker cp makes the file as root, and /tmp only lets its owner delete a file.
    compose(["exec", "-T", "--user", "root", "n8n", "rm", "-f", containerFile]);
  } catch {
    left.push(
      `The copy of ${name} in the n8n container may still be there, and it holds secrets or an address. ` +
        `Delete it, in the n8n folder, with:\n  docker compose exec --user root n8n rm -f ${containerFile}`,
    );
  }
  try {
    removeFolder(folder);
  } catch {
    left.push(`The copy of ${name} on this PC may still be there, in ${folder}. Delete that folder.`);
  }

  if (left.length === 0) {
    if (failure !== null) throw failure;
    return result;
  }
  if (failure === null) {
    throw new Error(`The step with ${name} went through, but a copy of it could not be deleted.\n${left.join("\n")}`);
  }
  failure.message += `\n${left.join("\n")}`;
  throw failure;
}

const n8nCli = (...args) => ["exec", "-T", "n8n", "n8n", ...args];

// Whether n8n already holds the credential with this id. What it exports is encrypted, and only
// whether it could be exported is looked at. When there is no such credential n8n says so as an error.
function credentialExists(compose, id) {
  try {
    compose(n8nCli("export:credentials", `--id=${id}`));
    return true;
  } catch (error) {
    if (/No credentials found with specified filters/.test(error.message)) return false;
    throw error;
  }
}

// What cannot be in the sender or the operator's address: a double quote or a backslash, which end or
// bend the string it is written into, or a control character, a line break among them, which breaks
// the line. Both are written into double-quoted strings in three Code nodes of the workflows, and
// `renderWorkflow` only escapes a value for the JSON file, which does nothing for the code inside it.
// So the node would fail when it ran, long after the import. Better to refuse here.
const UNSAFE_IN_CODE = /["\\\u0000-\u001f]/;

// What has to be right before n8n is touched. Says which setting is wrong, never what it holds.
function requireN8nSettings(env, { workflows }) {
  for (const name of SIGNING_SECRETS) {
    if (!isHexSecret(env[name])) throw new Error(`${name} in n8n/.env must be exactly 64 lowercase hex characters`);
  }
  if (workflows && isBlank(env.OPERATOR_EMAIL)) {
    throw new Error("OPERATOR_EMAIL in n8n/.env is empty: put the address of whoever runs the app there");
  }
  if (workflows) {
    for (const name of ["EMAIL_FROM", "OPERATOR_EMAIL"]) {
      if (typeof env[name] === "string" && UNSAFE_IN_CODE.test(env[name])) {
        throw new Error(
          `${name} in n8n/.env has a double quote, a backslash or a control character in it, which the workflows cannot take: take it out`,
        );
      }
    }
  }
}

// `n8n`: the credentials, and unless `credentialsOnly` the workflows too. A workflow is imported
// from a copy with this PC's settings filled in, then published. Returns nothing; says what it did.
export function runN8n({ env, credentialsOnly = false, compose, workflowsDir = WORKFLOWS_DIR, log = console.log }) {
  requireN8nSettings(env, { workflows: !credentialsOnly });
  const workflows = credentialsOnly ? [] : loadWorkflows(workflowsDir, workflowSettings(env));

  // Each n8n command starts n8n up as a program of its own, which takes a while, so say what is going on.
  log("Each n8n command takes about 25 seconds.");
  log("Looking for Resend API in n8n...");
  const resendExists = credentialExists(compose, CREDENTIAL_IDS.resend);
  const records = credentialRecords(env, { resendExists });
  log("Importing the credentials...");
  withFileInContainer(compose, "credentials.json", JSON.stringify(records), (file) => {
    compose(n8nCli("import:credentials", `--input=${file}`));
  });
  log(`Imported ${plural(records.length, "credential")}: ${records.map((record) => record.name).join(", ")}`);
  if (resendExists) log("Resend API was already there and is left as it is");

  if (credentialsOnly) return;
  for (const workflow of workflows) {
    log(`Importing ${workflow.id}...`);
    withFileInContainer(compose, `${workflow.id}.json`, workflow.json, (file) => {
      compose(n8nCli("import:workflow", `--input=${file}`));
    });
  }
  for (const workflow of workflows) {
    log(`Publishing ${workflow.id}...`);
    compose(n8nCli("publish:workflow", `--id=${workflow.id}`));
  }
  log(`Imported and published ${plural(workflows.length, "workflow")}`);
}

// `rotate`: new signing secrets in the .env file, then into n8n, then into Convex. While that goes
// on the two ends hold different secrets, so a request that crosses in the meantime is turned down.
// The file is written beside the old one and moved over it, so that a crash cannot leave half a
// file: it holds the key that every credential in n8n is encrypted with.
export function rotate({ envPath = ENV_PATH, applyToN8n, applyToConvex, log = console.log }) {
  const next = `${envPath}.new`;
  writeFileSync(next, rotateSigningSecrets(readFileSync(envPath, "utf8")), { mode: 0o600 });
  renameSync(next, envPath);
  log(`Wrote new values for ${SIGNING_SECRETS.join(", ")} in n8n/.env`);
  const env = parseEnv(readFileSync(envPath, "utf8"));
  try {
    applyToN8n(env);
    applyToConvex(env);
  } catch (error) {
    error.message +=
      "\nThe new secrets are in n8n/.env. Run `node scripts/automation.mjs n8n --credentials-only` and then `node scripts/automation.mjs convex` to finish.";
    throw error;
  }
}

// The two steps `rotate` takes with the new values: the credentials into n8n, and the settings into
// Convex. Only the credentials go into n8n. The workflows hold no secrets, so importing them again
// would change nothing that is signed. Every n8n command takes about 25 seconds, during which n8n and
// Convex hold different secrets and turn each other's requests down, so the fewer of them the better.
// And importing the workflows needs the operator's address, which has nothing to do with a secret.
// `makeCompose` and `makeSetter` are given the new values, so that an error hides those.
export function rotationSteps({ makeCompose, makeSetter, log = console.log }) {
  return {
    applyToN8n: (env) => runN8n({ env, credentialsOnly: true, compose: makeCompose(env), log }),
    applyToConvex: (env) => runConvex({ env, setVariable: makeSetter(env), log }),
  };
}

// ---- running things --------------------------------------------------------------------------

// Runs a program with an argument list and no shell, so nothing in an argument can be taken for
// something else. Output is held and thrown away on success. On failure the error carries what the
// program said on stderr (or on stdout when stderr is empty), with every secret replaced by ***.
export function runProgram(command, args, { cwd, input, secrets = [] } = {}) {
  const result = spawnSync(command, args, {
    cwd,
    input,
    encoding: "utf8",
    shell: false,
    windowsHide: true,
    timeout: 5 * 60 * 1000,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error) {
    throw new Error(redact(`could not run ${command}: ${result.error.code ?? result.error.message}`, secrets));
  }
  if (result.status !== 0) {
    const how = result.status === null ? `signal ${result.signal}` : `exit code ${result.status}`;
    // The secrets are hidden in all of the output before its end is cut. Cut first, and a secret that
    // straddles the cut would be left in part, which is as good as whole.
    const said = redact(result.stderr.trim() || result.stdout.trim(), secrets).slice(-2000);
    throw new Error(`${redact(`${command} ${args.join(" ")} failed with ${how}`, secrets)}\n${said}`);
  }
  return result.stdout;
}

const dockerCompose = (secrets) => (args, { input } = {}) =>
  runProgram("docker", ["compose", ...args], { cwd: N8N_DIR, input, secrets });

// Sets one variable on the Convex deployment. The value goes in on stdin, which `convex env set`
// reads when it is not given one, so it is never on a command line where another program on this
// PC could read it.
export const convexVariableSetter =
  (secrets, cli = CONVEX_CLI) =>
  (name, value) => {
    if (!existsSync(cli)) throw new Error("the convex package is not installed: run npm install");
    runProgram(process.execPath, [cli, "env", "set", name], { cwd: REPO_ROOT, input: value, secrets });
  };

function readEnvText() {
  if (!existsSync(ENV_PATH)) throw new Error("n8n/.env does not exist: run `node scripts/automation.mjs init` first");
  return readFileSync(ENV_PATH, "utf8");
}

const readEnv = () => parseEnv(readEnvText());

const secretsIn = (env) => [...SECRET_KEYS, "OPERATOR_EMAIL"].map((name) => env[name]);

// ---- the commands ----------------------------------------------------------------------------

const USAGE = `Usage: node scripts/automation.mjs <command>

  init                         write n8n/.env with fresh secrets (never overwrites)
  n8n [--credentials-only]     put the credentials, and the workflows, into the running n8n
  convex [--inbound-only]      set the environment variables on the Convex deployment
  rotate                       new signing secrets: the n8n credentials, then convex
`;

// What `init` says to do next, once the file is made, in the order that works. n8n has to be up before
// the script can put anything into it. The key for Resend is pasted into n8n's editor by hand, since
// the script never has it. Convex comes last: it starts sending only once it has all four settings,
// and n8n has to hold the credentials by then.
export const INIT_NEXT_STEPS = [
  "Next:",
  "  1. Put your address in OPERATOR_EMAIL in n8n/.env.",
  "  2. In the n8n folder, start n8n: docker compose up -d",
  "  3. Put the credentials and the workflows into it: node scripts/automation.mjs n8n",
  "  4. In the n8n editor (http://localhost:5678), open the Resend API credential and paste your Resend key into it.",
  "  5. Then set the variables on Convex: node scripts/automation.mjs convex",
].join("\n");

const COMMANDS = {
  init: {
    flags: [],
    run() {
      const names = initEnv();
      console.log(`Wrote n8n/.env with new values for ${names.join(", ")}`);
      console.log(INIT_NEXT_STEPS);
    },
  },
  n8n: {
    flags: ["--credentials-only"],
    run(flags) {
      const env = readEnv();
      runN8n({
        env,
        credentialsOnly: flags.includes("--credentials-only"),
        compose: dockerCompose(secretsIn(env)),
      });
    },
  },
  convex: {
    flags: ["--inbound-only"],
    run(flags) {
      const env = readEnv();
      runConvex({
        env,
        inboundOnly: flags.includes("--inbound-only"),
        setVariable: convexVariableSetter(secretsIn(env)),
      });
    },
  },
  rotate: {
    flags: [],
    run() {
      readEnvText();
      rotate(
        rotationSteps({
          makeCompose: (env) => dockerCompose(secretsIn(env)),
          makeSetter: (env) => convexVariableSetter(secretsIn(env)),
        }),
      );
    },
  },
};

export function main(argv) {
  const [name, ...flags] = argv;
  if (name === undefined) {
    console.error(USAGE);
    return 1;
  }
  const command = Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : undefined;
  if (!command) {
    console.error(`unknown command "${name}"\n\n${USAGE}`);
    return 1;
  }
  const unknown = flags.filter((flag) => !command.flags.includes(flag));
  if (unknown.length > 0) {
    console.error(`unknown option ${unknown.join(" ")} for ${name}\n\n${USAGE}`);
    return 1;
  }
  try {
    command.run(flags);
    return 0;
  } catch (error) {
    console.error(error.message);
    return 1;
  }
}

if (isEntryPoint(import.meta.url)) process.exitCode = main(process.argv.slice(2));
