// Assembles the server bundle: the folder that the CDK stack uploads as an asset and that the n8n host
// downloads at first boot. It holds the compose file, the Caddyfile, provision.sh and the workflows, and
// nothing else: not a .env, not node_modules, not whatever else lies beside them in the repo.
//
//   node scripts/build-server-bundle.mjs [--out <folder>]    (dist/server-bundle at the root of the repo)
//
// The CDK app (infra/bin/lendloop.ts) runs this before it builds the stack, so the stack never uploads an
// old copy. The same sources always give the same bytes: the asset hash, and with it the user data,
// changes only when a file really changes, because a changed user data replaces the instance.

import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isEntryPoint } from "./automation.mjs";
import { MAX_PROVISION_BYTES, checkDeploy } from "./check-deploy.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEPLOY_DIR = path.join(REPO_ROOT, "deploy");
const WORKFLOWS_DIR = path.join(REPO_ROOT, "n8n", "workflows");

// The files that come from the deploy folder, and the folder the workflows go into.
const DEPLOY_FILES = ["docker-compose.yml", "Caddyfile", "provision.sh"];
const WORKFLOWS_FOLDER = "workflows";
const USAGE = "Usage: node scripts/build-server-bundle.mjs [--out <folder>]";

export const defaultOutDir = () => path.join(REPO_ROOT, "dist", "server-bundle");

// The text with plain line ends. A checkout with Windows line ends would otherwise give a bundle with
// different bytes (and a script that bash cannot run: it reads the carriage return as part of a word).
const plainLineEnds = (text) => text.replaceAll("\r\n", "\n");

// True when `inner` is `outer` or lies under it.
function isInside(inner, outer) {
  const relative = path.relative(outer, inner);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

// Everything the bundle is made of, read and checked before any file is written, so that a bad source leaves
// the folder as it was.
function readSources(deployDir, workflowsDir) {
  const files = new Map();
  for (const name of DEPLOY_FILES) {
    const file = path.join(deployDir, name);
    if (!existsSync(file)) throw new Error(`${name} is missing from ${deployDir}`);
    files.set(name, plainLineEnds(readFileSync(file, "utf8")));
  }

  // provision.sh is put into the instance's user data, which EC2 limits to 16 KB and the stack fills in part.
  const provision = files.get("provision.sh");
  const bytes = Buffer.byteLength(provision);
  if (bytes > MAX_PROVISION_BYTES) {
    throw new Error(
      `provision.sh is ${bytes} bytes, over the limit of ${MAX_PROVISION_BYTES}: it is embedded in the instance's user data, which EC2 limits to 16 KB, and the stack adds its own lines in front`,
    );
  }

  if (!existsSync(workflowsDir) || !statSync(workflowsDir).isDirectory()) {
    throw new Error(`there are no workflow files: ${workflowsDir} is not a folder`);
  }
  const workflows = readdirSync(workflowsDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".json") && !entry.name.startsWith("."))
    .map((entry) => entry.name)
    .sort();
  if (workflows.length === 0) throw new Error(`there are no workflow files (*.json) in ${workflowsDir}`);
  for (const name of workflows) {
    const text = plainLineEnds(readFileSync(path.join(workflowsDir, name), "utf8"));
    try {
      JSON.parse(text);
    } catch {
      throw new Error(`${name} is not valid JSON`);
    }
    files.set(`${WORKFLOWS_FOLDER}/${name}`, text);
  }
  return files;
}

// What already lies in the output folder that is not part of a server bundle, as paths relative to it.
function foreignEntries(outDir) {
  const own = new Set([...DEPLOY_FILES, WORKFLOWS_FOLDER]);
  const foreign = [];
  for (const entry of readdirSync(outDir, { withFileTypes: true })) {
    if (!own.has(entry.name)) {
      foreign.push(entry.name);
    } else if (entry.name === WORKFLOWS_FOLDER) {
      if (!entry.isDirectory()) {
        foreign.push(entry.name);
        continue;
      }
      for (const inner of readdirSync(path.join(outDir, WORKFLOWS_FOLDER), { withFileTypes: true })) {
        if (!inner.isFile() || !inner.name.endsWith(".json")) foreign.push(`${WORKFLOWS_FOLDER}/${inner.name}`);
      }
    }
  }
  return foreign;
}

// Writes the bundle into `outDir`, replacing any bundle that is there, and returns the files in it as paths
// relative to it, sorted. It refuses a folder that holds anything that is not a bundle, and one that holds
// or is a source folder: clearing it would delete things that are not its own.
export async function buildServerBundle({ outDir, deployDir = DEPLOY_DIR, workflowsDir = WORKFLOWS_DIR } = {}) {
  if (typeof outDir !== "string" || outDir === "") throw new Error("outDir is required: the folder to build the bundle in");
  const out = path.resolve(outDir);
  const deploy = path.resolve(deployDir);
  const workflows = path.resolve(workflowsDir);

  const files = readSources(deploy, workflows);

  for (const source of [deploy, workflows]) {
    if (isInside(source, out) || isInside(out, source)) {
      throw new Error(`the bundle folder ${out} is, holds or lies in a source folder (${source}): it would be cleared`);
    }
  }
  if (existsSync(out)) {
    if (!statSync(out).isDirectory()) throw new Error(`${out} is not a folder`);
    const foreign = foreignEntries(out);
    if (foreign.length > 0) {
      throw new Error(`refusing to clear ${out}: it holds ${foreign.join(", ")}, which is not part of a server bundle`);
    }
  }

  for (const name of [...DEPLOY_FILES, WORKFLOWS_FOLDER]) rmSync(path.join(out, name), { recursive: true, force: true });
  mkdirSync(path.join(out, WORKFLOWS_FOLDER), { recursive: true });
  for (const [name, text] of files) {
    writeFileSync(path.join(out, name), text, { mode: name === "provision.sh" ? 0o755 : 0o644 });
  }
  return [...files.keys()].sort();
}

export async function main(argv, { deployDir = DEPLOY_DIR, workflowsDir = WORKFLOWS_DIR, referenceCompose, log = console.log, warn = console.error } = {}) {
  let outDir = defaultOutDir();
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--out" && i + 1 < argv.length && !argv[i + 1].startsWith("--")) {
      outDir = argv[(i += 1)];
    } else {
      warn(USAGE);
      return 1;
    }
  }

  // The bundle is only built from files that pass the check, so a deploy cannot ship one that does not.
  const problems = checkDeploy(deployDir, referenceCompose ? { referenceCompose } : {});
  if (problems.length > 0) {
    for (const problem of problems) warn(problem);
    warn(`the deploy folder breaks ${problems.length} ${problems.length === 1 ? "rule" : "rules"}: no bundle was built`);
    return 1;
  }
  try {
    const written = await buildServerBundle({ outDir, deployDir, workflowsDir });
    for (const name of written) log(name);
    return 0;
  } catch (error) {
    warn(error.message);
    return 1;
  }
}

if (isEntryPoint(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
