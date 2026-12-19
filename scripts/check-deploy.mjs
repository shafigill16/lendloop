// Checks the three files that make up the n8n host: deploy/docker-compose.yml, deploy/Caddyfile and
// deploy/provision.sh. The host is public, holds the secrets of the whole app, and is replaced (not
// patched) whenever a file in the bundle changes, so a slip here is found by this check and not by
// the deploy. One line to a problem.
//
//   node scripts/check-deploy.mjs [folder]      (the folder is deploy by default)
//
// It never prints what it found, only where: a problem names the service and the setting, never a
// value, so a secret that slipped into a file does not get into the log of the check.

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isEntryPoint } from "./automation.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_FOLDER = path.join(REPO_ROOT, "deploy");
const DEFAULT_REFERENCE = path.join(REPO_ROOT, "n8n", "docker-compose.yml");

// EC2 allows 16 KB of user data, and the stack puts provision.sh into it after about 2.5 KB of its own
// lines (the bundle's address, the attachment of the data volume). Well under the rest, so that the
// stack can grow a little without a surprise at deploy time.
export const MAX_PROVISION_BYTES = 10 * 1024;

// Where everything that must outlive the instance lives: the separate data volume.
const DATA_ROOT = "/var/lib/lendloop";
// The shortest time a container is given to stop. An instance replacement terminates the old instance, and
// Docker stops its containers on the way out: Postgres and n8n need time to shut down cleanly.
const MIN_STOP_SECONDS = 60;
const STOP_NEEDS_TIME = ["postgres", "n8nio/n8n"];
// The images whose tag is the one that n8n/docker-compose.yml (the setup on this PC) runs.
const SAME_TAG_AS_LOCAL = ["n8nio/n8n", "n8nio/runners", "postgres"];
// Only Caddy publishes ports, and only these two.
const CADDY_PORTS = ["80:80", "443:443"];
// What the compose file must not name: these reach n8n as credentials and as text in the imported workflows,
// never as the environment of a container.
const NOT_FOR_CONTAINERS = ["LENDLOOP_TO_N8N_SECRET", "N8N_TO_LENDLOOP_SECRET", "OPERATOR_EMAIL", "EMAIL_FROM"];
const HOSTNAME = "n8n.shafigill.com";

const plural = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`;

// ---- reading the compose file -----------------------------------------------------------------

const unquote = (value) => value.trim().replace(/^(["'])(.*)\1$/, "$2");

// The text without comments or carriage returns. A comment starts at a # that follows a space or begins the line.
const withoutComments = (text) => text.replace(/\r/g, "").replace(/(^|\s)#.*$/gm, "");

const indentOf = (line) => line.length - line.trimStart().length;

// The services of a compose file: { top, services }, where `top` holds its top-level keys and each service
// its name and the lines of its body (indented more than the name). Only the plain block style this
// repo's compose files are written in is read.
function parseCompose(text) {
  const top = new Set();
  const services = new Map();
  let inServices = false;
  let current = null;
  for (const line of withoutComments(text).split("\n")) {
    if (line.trim() === "") continue;
    const indent = indentOf(line);
    if (indent === 0) {
      const key = line.match(/^([A-Za-z0-9_.-]+):/)?.[1];
      if (key) top.add(key);
      inServices = key === "services";
      current = null;
    } else if (inServices && indent === 2) {
      const name = line.trim().match(/^([A-Za-z0-9_.-]+):$/)?.[1];
      current = name ? { name, lines: [] } : null;
      if (current) services.set(name, current);
    } else if (inServices && current) {
      current.lines.push(line);
    }
  }
  return { top, services };
}

// The value of a setting written on one line at the first level of a service: `restart: unless-stopped`.
function scalarOf(service, key) {
  for (const line of service.lines) {
    const match = line.match(new RegExp(`^ {4}${key}:\\s*(.*)$`));
    if (match && indentOf(line) === 4) return unquote(match[1]);
  }
  return undefined;
}

// The lines under a setting at the first level of a service (`ports:`, `logging:` ...).
function blockOf(service, key) {
  const start = service.lines.findIndex((line) => indentOf(line) === 4 && new RegExp(`^ {4}${key}:\\s*$`).test(line));
  if (start === -1) return undefined;
  const block = [];
  for (const line of service.lines.slice(start + 1)) {
    if (indentOf(line) <= 4) break;
    block.push(line);
  }
  return block;
}

const hasKey = (service, key) => service.lines.some((line) => indentOf(line) === 4 && new RegExp(`^ {4}${key}:`).test(line));

function parseImage(image) {
  const slash = image.lastIndexOf("/");
  const colon = image.lastIndexOf(":");
  return colon > slash ? { repo: image.slice(0, colon), tag: image.slice(colon + 1) } : { repo: image, tag: "" };
}

// The ports a service publishes, as written ("80:80"), or null when they are written in a form not read here.
function portsOf(service) {
  const inline = scalarOf(service, "ports");
  if (inline?.startsWith("[")) return inline.slice(1, -1).split(",").map(unquote).filter(Boolean);
  const block = blockOf(service, "ports");
  if (!block) return [];
  const ports = [];
  for (const line of block) {
    const item = line.trim().match(/^-\s*(.+)$/);
    if (!item || /:\s/.test(item[1]) || item[1].endsWith(":")) return null;
    ports.push(unquote(item[1]));
  }
  return ports;
}

// What the volumes of a service mount: { source, form }, in either the long or the short form.
function volumesOf(service) {
  const block = blockOf(service, "volumes") ?? [];
  const mounts = [];
  let long = null;
  for (const line of block) {
    const typed = line.match(/^\s*-\s*type:\s*(\S+)/);
    const item = line.match(/^\s*-\s*(\S.*)$/);
    if (typed) {
      long = { form: "long", type: unquote(typed[1]), source: "" };
      mounts.push(long);
    } else if (item) {
      long = null;
      const text = unquote(item[1]);
      mounts.push({ form: "short", type: "", source: text.split(":")[0], text });
    } else if (long) {
      const source = line.match(/^\s*source:\s*(\S+)/);
      if (source) long.source = unquote(source[1]);
      const create = line.match(/^\s*create_host_path:\s*(\S+)/);
      if (create) long.createHostPath = unquote(create[1]).toLowerCase();
    }
  }
  return mounts;
}

// Every environment setting of a service as [name, value], in the map form (NAME: value) or the list form
// (- NAME=value).
function envEntries(service) {
  const entries = [];
  for (const line of blockOf(service, "environment") ?? []) {
    const map = line.match(/^\s+([A-Za-z_][A-Za-z0-9_]*):\s*(.*)$/);
    const list = line.match(/^\s+-\s*([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (map) entries.push([map[1], unquote(map[2])]);
    else if (list) entries.push([list[1], unquote(list[2])]);
  }
  return entries;
}

// An environment setting of a service, in the map form (NAME: value) or the list form (- NAME=value).
function envOf(service, name) {
  for (const line of blockOf(service, "environment") ?? []) {
    const map = line.match(new RegExp(`^\\s+${name}:\\s*(.*)$`));
    if (map) return unquote(map[1]);
    const list = line.match(new RegExp(`^\\s+-\\s*${name}=(.*)$`));
    if (list) return unquote(list[1]);
  }
  return undefined;
}

// A duration written as Compose reads it (60s, 1m30s, 1.5m, 2h, 500ms) in seconds, or NaN.
function seconds(duration) {
  const text = duration.trim();
  if (text === "") return Number.NaN;
  const units = { ns: 1e-9, us: 1e-6, µs: 1e-6, ms: 1e-3, s: 1, m: 60, h: 3600 };
  const parts = [...text.matchAll(/(\d+(?:\.\d+)?)(ns|us|µs|ms|s|m|h)/g)];
  if (parts.map((part) => part[0]).join("") !== text) return Number.NaN;
  return parts.reduce((sum, [, amount, unit]) => sum + Number(amount) * units[unit], 0);
}

// ---- the rules --------------------------------------------------------------------------------

function checkCompose(text, referenceText, problems) {
  const file = "docker-compose.yml";
  const add = (message) => problems.push(`${file}: ${message}`);
  const { top, services } = parseCompose(text);

  // The parser below reads one plain style of YAML, and these are the ways of writing it differently that would
  // hide a setting from it (an env_file or a port brought in by a merge, say), so they are refused outright.
  const plainYaml = withoutComments(text);
  if (/^\s*<<:/m.test(plainYaml) || /^\s*(extends|include):/m.test(plainYaml) || /(:|-)\s+[&*][A-Za-z0-9_][\w-]*/.test(plainYaml)) {
    add("uses YAML merge keys (<<:), anchors or aliases (& and *), extends or include, which this check does not read: write each service out in full");
  }

  if (top.has("volumes")) {
    add(`top-level volumes: named volumes live on the root volume, which is thrown away with the instance; use bind mounts under ${DATA_ROOT}/`);
  }

  for (const name of NOT_FOR_CONTAINERS) {
    if (withoutComments(text).includes(name)) add(`${name} must not reach a container (provision.sh reads it; the containers do not)`);
  }

  // The image tags: pinned, and the ones that run on this PC.
  const local = referenceText === null ? null : parseCompose(referenceText);
  const localTags = new Map();
  for (const service of local?.services.values() ?? []) {
    const image = scalarOf(service, "image");
    if (image) localTags.set(parseImage(image).repo, parseImage(image).tag);
  }
  const seen = new Set();
  for (const service of services.values()) {
    const image = scalarOf(service, "image") ?? "";
    const { repo, tag } = parseImage(image);
    seen.add(repo);
    if (!/^\d+\.\d+/.test(tag)) {
      add(`${service.name}: image ${image || "(none)"} is not pinned to a version`);
    } else if (SAME_TAG_AS_LOCAL.includes(repo) && localTags.has(repo) && localTags.get(repo) !== tag) {
      add(`${service.name}: image ${image} must have the tag ${localTags.get(repo)} that n8n/docker-compose.yml runs`);
    }
  }
  for (const repo of SAME_TAG_AS_LOCAL) {
    if (local && !localTags.has(repo)) add(`n8n/docker-compose.yml has no ${repo} image to compare with`);
    if (!seen.has(repo)) add(`no service runs ${repo}`);
  }

  let caddy = null;
  for (const service of services.values()) {
    const { repo } = parseImage(scalarOf(service, "image") ?? "");
    const isCaddy = repo === "caddy";
    if (isCaddy) caddy = service;

    if (hasKey(service, "env_file")) add(`${service.name}: env_file is not allowed: values reach containers by \${VAR} substitution only`);

    // The ports. Only Caddy publishes any, and only its two.
    const ports = portsOf(service);
    if (ports === null) {
      add(`${service.name}: ports are written in a form this check does not read: use "80:80"`);
    } else if (!isCaddy && ports.length > 0) {
      add(`${service.name}: publishes ${ports.join(", ")}; only caddy publishes ports`);
    } else if (isCaddy) {
      const extra = ports.filter((port) => !CADDY_PORTS.includes(port));
      if (extra.length > 0) add(`${service.name}: publishes ${extra.join(", ")}; only ${CADDY_PORTS.join(" and ")} are allowed`);
      for (const port of CADDY_PORTS) if (!ports.includes(port)) add(`${service.name}: does not publish ${port}`);
    }
    if (scalarOf(service, "network_mode") === "host") add(`${service.name}: network_mode: host goes round the port rule`);
    if (scalarOf(service, "privileged")?.toLowerCase() === "true") add(`${service.name}: privileged: true is not allowed`);
    if (scalarOf(service, "pid") === "host") add(`${service.name}: pid: host is not allowed`);

    // Volumes: everything that must outlive the instance is a bind mount on the data volume.
    for (const mount of volumesOf(service)) {
      const source = mount.source;
      const text = mount.text ?? source;
      if (text.includes("docker.sock")) {
        add(`${service.name}: mounts the Docker socket (docker.sock), which is root on the host`);
      } else if (mount.form === "long" && mount.type !== "bind") {
        add(`${service.name}: a ${mount.type || "typeless"} volume ${source}: only bind mounts under ${DATA_ROOT}/ may hold data`);
      } else if (source === "./Caddyfile") {
        // The one file that comes from the bundle folder and not from the data volume.
      } else if (!source.startsWith("/") && !source.startsWith(".")) {
        add(`${service.name}: volume ${source} is a named volume, which lives on the root volume; use a bind mount under ${DATA_ROOT}/`);
      } else if (!source.startsWith(`${DATA_ROOT}/`) || source.split("/").includes("..")) {
        add(`${service.name}: bind mount ${source} is not under ${DATA_ROOT}/, so it is lost when the instance is replaced`);
      } else if (mount.form !== "long" || mount.createHostPath !== "false") {
        add(
          `${service.name}: bind mount ${source} must be written in the long form with create_host_path: false, so that Docker refuses to start the container when the data volume is not mounted, instead of creating the folder on the root disk`,
        );
      }
    }

    // A restart policy, log rotation and a memory limit on every service.
    const restart = scalarOf(service, "restart");
    if (restart === undefined || ["no", "none", "false"].includes(restart.toLowerCase())) {
      add(`${service.name}: no restart policy (restart: unless-stopped)`);
    }
    const logging = (blockOf(service, "logging") ?? []).join("\n");
    if (logging === "") {
      add(`${service.name}: no logging block: log rotation needs max-size and max-file`);
    } else {
      for (const key of ["max-size", "max-file"]) {
        if (!new RegExp(`^\\s+${key}:\\s*\\S`, "m").test(logging)) add(`${service.name}: logging has no ${key}`);
      }
    }
    if (scalarOf(service, "mem_limit") === undefined) add(`${service.name}: no mem_limit: one service can use up the 2 GB of the host`);

    if (STOP_NEEDS_TIME.includes(repo)) {
      const grace = scalarOf(service, "stop_grace_period");
      if (grace === undefined || !(seconds(grace) >= MIN_STOP_SECONDS)) {
        add(`${service.name}: stop_grace_period must be at least ${MIN_STOP_SECONDS}s so that a replaced instance stops it cleanly`);
      }
    }

    // A secret is read from the environment of the host by ${NAME:?message}: never a literal in the file, and never
    // an interpolation that carries on when the value is missing. (The four names that must not reach a container
    // are reported above.)
    for (const [name, value] of envEntries(service)) {
      const isSecret = /(KEY|TOKEN|PASSWORD|SECRET)$/.test(name) && !NOT_FOR_CONTAINERS.includes(name);
      if (isSecret && !/^\$\{[A-Za-z_][A-Za-z0-9_]*:\?[^}]+\}$/.test(value)) {
        add(`${service.name}: ${name} must be a \${NAME:?message} interpolation, never a literal value`);
      }
    }

    if (repo === "n8nio/n8n") {
      // The settings the host depends on: https all the way, one proxy, workflows that cannot read the
      // environment, and Code steps that run in the runners container.
      const must = (name, accept, message) => {
        const value = envOf(service, name);
        if (value === undefined || !accept(value)) add(`${service.name}: ${name} ${message}`);
      };
      const publicUrl = (value) => {
        try {
          const url = new URL(value);
          return url.protocol === "https:" && url.host === HOSTNAME;
        } catch {
          return false;
        }
      };
      must("N8N_SECURE_COOKIE", (value) => value.toLowerCase() === "true", 'must be set to "true": the editor is on https');
      must("N8N_BLOCK_ENV_ACCESS_IN_NODE", (value) => value.toLowerCase() === "true", 'must be set to "true": workflows read their secrets from credentials, never from the environment');
      must("N8N_PROXY_HOPS", (value) => value === "1", 'must be set to "1": Caddy is the one proxy in front of n8n');
      must("N8N_PROTOCOL", (value) => value.toLowerCase() === "https", 'must be set to "https"');
      must("N8N_EDITOR_BASE_URL", publicUrl, `must be set to the https address of ${HOSTNAME}`);
      must("N8N_WEBHOOK_URL", publicUrl, `must be set to the https address of ${HOSTNAME}`);
      must("N8N_RUNNERS_MODE", (value) => value === "external", 'must be set to "external": Code steps run in the runners container');
    }
  }
  if (caddy === null) add("no service runs caddy");
}

// The top level of a Caddyfile, from its text without comments: { sites, globals, stray }. A block opens on a line
// that ends with { and closes on a line that is only }; the line that opens a block at the top is its header.
// `sites` are the blocks with an address, `globals` the ones without (the global options), and `stray` the lines
// at the top that open nothing (a site written without braces, a directive outside every block). Each block
// holds its lines, with how deep each one is (1 is the block's own level).
function caddyBlocks(code) {
  const sites = [];
  const globals = [];
  const stray = [];
  let depth = 0;
  let block = null;
  for (const raw of code.split("\n")) {
    const line = raw.trim();
    if (line === "") continue;
    if (depth === 0) {
      if (line.endsWith("{")) {
        block = { header: line, lines: [] };
        (line === "{" ? globals : sites).push(block);
        depth = 1;
      } else {
        stray.push(line);
      }
    } else if (line === "}") {
      depth -= 1;
    } else {
      block.lines.push({ text: line, depth });
      if (line.endsWith("{")) depth += 1;
    }
  }
  return { sites, globals, stray };
}

// The named matchers of a Caddyfile: { name, paths, methods, notMethods }, from the one-line form
// (`@name path /a /b`) and the block form (`@name { path /a ... not method POST }`).
function matchersOf(code) {
  const matchers = [];
  const lines = code.split("\n").map((line) => line.trim());
  for (let i = 0; i < lines.length; i += 1) {
    const one = lines[i].match(/^@(\S+)\s+path\s+(.+)$/);
    const block = lines[i].match(/^@(\S+)\s*\{$/);
    if (one) {
      matchers.push({ name: one[1], paths: one[2].split(/\s+/), methods: [], notMethods: [] });
    } else if (block) {
      const matcher = { name: block[1], paths: [], methods: [], notMethods: [] };
      for (i += 1; i < lines.length && lines[i] !== "}"; i += 1) {
        const path = lines[i].match(/^path\s+(.+)$/);
        const method = lines[i].match(/^method\s+(.+)$/);
        const notMethod = lines[i].match(/^not\s+method\s+(.+)$/);
        if (path) matcher.paths.push(...path[1].split(/\s+/));
        if (method) matcher.methods.push(...method[1].split(/\s+/));
        if (notMethod) matcher.notMethods.push(...notMethod[1].split(/\s+/));
      }
      matchers.push(matcher);
    }
  }
  return matchers;
}

// The response header fields the site block sets for every request, from its lines: { field (lower case): value }.
// Both forms are read: `header Field value` and a `header { Field value }` block, with the defer prefix > or none.
// A header with a matcher (header @name Field value) is for some requests only and is not counted, nor is a block
// that has a `match` line (some responses only), and a field that is deleted (-Field) is not set.
function responseHeaders(lines) {
  const fields = new Map();
  const set = (text) => {
    const match = text.match(/^[>+?]?([A-Za-z0-9-]+)\s+(.+)$/);
    if (match) fields.set(match[1].toLowerCase(), unquote(match[2]));
  };
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].depth !== 1) continue;
    const one = lines[i].text.match(/^header\s+(?![@/*{-])(\S.*)$/);
    if (one) {
      set(one[1]);
    } else if (/^header\s*\{$/.test(lines[i].text)) {
      const own = [];
      for (let j = i + 1; j < lines.length && lines[j].depth > 1; j += 1) if (lines[j].depth === 2) own.push(lines[j].text);
      if (!own.some((text) => /^match\b/.test(text))) own.forEach(set);
    }
  }
  return fields;
}

// A size as Caddy reads it (go-humanize): 1MB is a million bytes, 1MiB is 1048576. NaN for what is not one.
function sizeInBytes(text) {
  const match = text.trim().match(/^(\d+(?:\.\d+)?)\s*([A-Za-z]*)$/);
  const units = { "": 1, b: 1, kb: 1e3, mb: 1e6, gb: 1e9, kib: 1024, mib: 1024 ** 2, gib: 1024 ** 3 };
  if (!match || !Object.hasOwn(units, match[2].toLowerCase())) return Number.NaN;
  return Number(match[1]) * units[match[2].toLowerCase()];
}

// The most a webhook may carry, and the longest HSTS the site may set before the live pass has shown that https
// works everywhere (a browser remembers it that long).
const MAX_WEBHOOK_BODY_BYTES = 1024 * 1024;
const MAX_HSTS_SECONDS = 86400;
const PROXY_LINE = "reverse_proxy n8n:5678";

function checkCaddyfile(text, problems) {
  const add = (message) => problems.push(`Caddyfile: ${message}`);
  const code = withoutComments(text);
  const matchers = matchersOf(code);
  const answers = [...code.matchAll(/^\s*respond\s+@(\S+)\s+(\d{3})\b/gm)].map((match) => ({ name: match[1], status: Number(match[2]) }));
  const answeredWith = (matcher, accept) => answers.some((answer) => answer.name === matcher.name && accept(answer.status));

  // Port 80 may only answer the certificate check and redirect to https, which is what a bare host name as the
  // site address gets from Caddy. So the site is pinned as an allow-list and not as a list of bad spellings: one
  // block, opened by exactly the host name (no scheme, no port, no list of addresses), and none of the options
  // that move or switch off the redirect. A deny-list misses host:80, a list with an http:// address in it,
  // and a global http_port.
  const { sites, globals, stray } = caddyBlocks(code);
  const lines = [...sites, ...globals].flatMap((block) => block.lines.map((line) => line.text));
  const plain = "port 80 may only answer the certificate check and redirect to https";
  if (sites.length !== 1 || sites[0].header !== `${HOSTNAME} {` || stray.length > 0) {
    add(`the only site must be one block opened by exactly \`${HOSTNAME} {\` (no scheme, no port, no list of addresses, nothing outside the block): ${plain}`);
  }
  const onlyEmail = globals.length <= 1 && globals.every((block) => block.lines.every((line) => /^email\s+\S+$/.test(line.text)));
  if (!onlyEmail || lines.some((line) => /^(bind|http_port|https_port|auto_https|servers)\b/.test(line))) {
    add(`has a global option other than email, or a bind, http_port, https_port, auto_https or servers line, each of which can move or switch off the redirect: ${plain}`);
  }

  const refusesTest = matchers.some(
    (matcher) =>
      matcher.paths.some((one) => one === "/webhook-test/*" || one === "/webhook-test*") &&
      matcher.methods.length === 0 &&
      matcher.notMethods.length === 0 &&
      answeredWith(matcher, (status) => status >= 400 && status < 500),
  );
  if (!refusesTest) {
    add("/webhook-test/* is not refused: it needs a path matcher for /webhook-test/* and a respond with a 4xx status that uses it");
  }

  const onlyPost = matchers.some(
    (matcher) =>
      matcher.paths.some((one) => one === "/webhook/*" || one === "/webhook*") &&
      matcher.methods.length === 0 &&
      matcher.notMethods.map((method) => method.toUpperCase()).includes("POST") &&
      answeredWith(matcher, (status) => status === 405),
  );
  if (!onlyPost) {
    add("/webhook/* is not limited to POST: it needs a path matcher for /webhook/*, `not method POST`, and a respond 405 that uses it");
  }

  // The rest is about the site block itself: the one that is for this host, or else the first.
  const site = sites.find((block) => block.header.includes(HOSTNAME)) ?? sites[0];
  if (site === undefined) return;

  // Nothing proxies anywhere else, and nothing comes after it.
  const last = site.lines.at(-1);
  if (last?.depth !== 1 || last.text !== PROXY_LINE) {
    add(`the site block must end with \`${PROXY_LINE}\`, the only upstream, written at the block's own level`);
  }

  // The response headers. HSTS is short-lived on purpose: browsers remember it for as long as it says, so a mistake
  // is undone within a day. Neither includeSubDomains nor preload belongs on a host of a shared domain.
  const fields = responseHeaders(site.lines);
  const hsts = fields.get("strict-transport-security")?.match(/^max-age=(\d+);?$/);
  if (!hsts || Number(hsts[1]) < 1 || Number(hsts[1]) > MAX_HSTS_SECONDS) {
    add(`Strict-Transport-Security must be set to max-age=<1 to ${MAX_HSTS_SECONDS}> and nothing else: it is short on purpose, and is raised only after the live pass`);
  }
  if (fields.get("x-content-type-options")?.toLowerCase() !== "nosniff") add("X-Content-Type-Options nosniff is not set");
  if (fields.get("referrer-policy")?.toLowerCase() !== "no-referrer") add("Referrer-Policy no-referrer is not set");

  // A body cap that covers /webhook/*: on every path, on that path, or on a named matcher that holds it.
  const coversWebhooks = (matcher) =>
    matcher === undefined ||
    matcher === "*" ||
    matcher === "/webhook/*" ||
    matcher === "/webhook*" ||
    (matcher.startsWith("@") &&
      matchers.some((one) => `@${one.name}` === matcher && one.paths.some((path) => path === "/webhook/*" || path === "/webhook*")));
  const capped = site.lines.some((line, i) => {
    const open = line.depth === 1 ? line.text.match(/^request_body(?:\s+(\S+))?\s*\{$/) : null;
    if (!open || !coversWebhooks(open[1])) return false;
    for (let j = i + 1; j < site.lines.length && site.lines[j].depth > 1; j += 1) {
      const size = site.lines[j].depth === 2 ? site.lines[j].text.match(/^max_size\s+(.+)$/) : null;
      if (size) return sizeInBytes(size[1]) <= MAX_WEBHOOK_BODY_BYTES;
    }
    return false;
  });
  if (!capped) add("/webhook/* has no request_body { max_size } of at most 1 MB: n8n would read a body of any size");
}

function checkProvision(text, problems) {
  const add = (message) => {
    if (!problems.includes(`provision.sh: ${message}`)) problems.push(`provision.sh: ${message}`);
  };
  const bytes = Buffer.byteLength(text.replaceAll("\r", ""));
  if (bytes > MAX_PROVISION_BYTES) {
    add(`${bytes} bytes is over the limit of ${MAX_PROVISION_BYTES} bytes: the script is embedded in the instance's user data, which EC2 limits to 16 KB, and the stack adds its own lines in front`);
  }
  const code = text
    .replaceAll("\r", "")
    .split("\n")
    .filter((line) => !/^\s*#/.test(line))
    .join("\n");

  if (/(^|[\s;&|(])(?:set\s+-[A-Za-z]*x[A-Za-z]*|set\s+-o\s+xtrace|(?:ba)?sh\s+-[A-Za-z]*x)\b/m.test(code)) {
    add("turns xtrace on (set -x or bash -x), which would print every secret it handles into the log");
  }
  if (!/^set -(?=[A-Za-z]*e)(?=[A-Za-z]*u)[A-Za-z]*o pipefail\s*$/m.test(code)) {
    add("does not start strict mode (set -Eeuo pipefail)");
  }

  // A disk is formatted only when nothing says that it holds data, and the data volume holds the database: blkid -p
  // finds no signature, wipefs lists none either (it knows more kinds, a partition table among them), and lsblk shows
  // nothing mounted from the disk or stacked on it, in that order and all before mkfs. A first megabyte of zeros is
  // not a proof: a new encrypted volume is not zero-filled, so that test refuses to format a blank volume. mkfs is
  // run without -f, so that it refuses once more when it can see a filesystem, and wipefs only ever lists.
  const live = code
    .split("\n")
    .map((line) => line.replace(/\s#.*$/, ""))
    .join("\n");
  const format = live.search(/\bmkfs(\.\w+)?\b/);
  if (format !== -1) {
    const probe = live.search(/\bblkid\s+-p\b/);
    const listing = live.search(/\bwipefs\b/);
    const stacked = live.search(/\blsblk\b/);
    const before = (at) => at !== -1 && at < format;
    if (!before(probe) || !before(listing) || !before(stacked) || probe > listing) {
      add("formats a disk without first probing it (blkid -p), listing its signatures (wipefs --no-act) and checking what is mounted from it or stacked on it (lsblk), in that order");
    }
  }
  // The words that follow a command on its line, up to the next shell separator.
  const argumentsOf = (command) => [...live.matchAll(new RegExp(`\\b${command}\\b([^\\n;&|)]*)`, "g"))].map((match) => match[1].split(/\s+/).filter(Boolean));
  for (const words of argumentsOf("mkfs(?:\\.\\w+)?")) {
    if (words.some((word) => /^-[A-Za-z]*[fFC][A-Za-z]*$/.test(word) || word === "--force")) {
      add("runs mkfs with -f (or its synonyms -C and -F, or --force): without it mkfs refuses a filesystem that it can see, the last guard of the data volume");
    }
  }
  for (const words of argumentsOf("wipefs")) {
    const clusters = words.filter((word) => /^-[A-Za-z]+$/.test(word));
    const erases =
      clusters.some((word) => /[afo]/.test(word)) || words.some((word) => word === "--all" || word === "--force" || word.startsWith("--offset"));
    const onlyLists = clusters.some((word) => word.includes("n")) || words.includes("--no-act");
    if (erases || !onlyLists) add("runs wipefs in a form that could erase signatures: it may only list them, as wipefs --no-act <device>");
  }

  // The instance role may read parameter/lendloop/n8n/* and no more. GetParametersByPath is checked against
  // the path as it is written in the request, and /lendloop/n8n without its slash is not covered by that.
  const slashMessage = "the parameters are read from a path with no trailing slash, which the instance role does not cover: write /lendloop/n8n/";
  if (!/get-parameters-by-path/.test(code)) add("does not read the parameters with get-parameters-by-path");
  if (/\/lendloop\/n8n(?!\/)/.test(code)) add(slashMessage);
  for (const [, value] of code.matchAll(/--path\s+("[^"]*"|'[^']*'|\S+)/g)) {
    const given = unquote(value);
    // The variable carries the slash (its default is checked above, and the script refuses one without).
    if (/^\$\{?PARAMETER_PATH\}?$/.test(given)) continue;
    if (!given.endsWith("/")) add(slashMessage);
  }
}

// The .env that provision.sh writes holds the variables that the compose file reads and no others, so that the
// signing secrets, the operator's address, the sender and the API address (which only provision.sh needs) are
// never on the disk. The set is computed from the compose file, and the script lists it in ENV_NAMES: this is
// what keeps the two from drifting apart. The names that must not reach a container are another rule.
function checkEnvNames(composeText, provisionText, problems) {
  const code = provisionText
    .replaceAll("\r", "")
    .split("\n")
    .filter((line) => !/^\s*#/.test(line))
    .join("\n");
  const listed = code.match(/^ENV_NAMES="([^"]*)"\s*$/m)?.[1].split(/\s+/).filter(Boolean);
  const read = new Set(
    [...withoutComments(composeText).matchAll(/\$\{([A-Z][A-Z0-9_]*)/g)]
      .map((match) => match[1])
      .filter((name) => !NOT_FOR_CONTAINERS.includes(name)),
  );
  if (listed === undefined) {
    problems.push('provision.sh: has no ENV_NAMES="..." line: it must list the variables that docker-compose.yml reads, which are all it writes into .env');
    return;
  }
  const missing = [...read].filter((name) => !listed.includes(name));
  const extra = listed.filter((name) => !read.has(name));
  if (missing.length > 0 || extra.length > 0) {
    const said = [missing.length > 0 ? `missing ${missing.join(", ")}` : "", extra.length > 0 ? `not read by the compose file: ${extra.join(", ")}` : ""];
    problems.push(`provision.sh: ENV_NAMES must be exactly the variables docker-compose.yml reads (${said.filter(Boolean).join("; ")})`);
  }
}

// The problems in a deploy folder, one line each; an empty list means it is fine. `referenceCompose` is
// the compose file of the setup on this PC, whose image tags the deploy folder must use as well.
export function checkDeploy(folder, { referenceCompose = DEFAULT_REFERENCE } = {}) {
  const problems = [];
  const read = (name) => (existsSync(path.join(folder, name)) ? readFileSync(path.join(folder, name), "utf8") : null);
  const compose = read("docker-compose.yml");
  const caddyfile = read("Caddyfile");
  const provision = read("provision.sh");

  if (compose === null) {
    problems.push("docker-compose.yml: is missing");
  } else if (!existsSync(referenceCompose)) {
    problems.push("reference n8n/docker-compose.yml is missing, so the image tags cannot be compared");
    checkCompose(compose, null, problems);
  } else {
    checkCompose(compose, readFileSync(referenceCompose, "utf8"), problems);
  }
  if (compose !== null && provision !== null) checkEnvNames(compose, provision, problems);
  if (caddyfile === null) problems.push("Caddyfile: is missing");
  else checkCaddyfile(caddyfile, problems);
  if (provision === null) problems.push("provision.sh: is missing");
  else checkProvision(provision, problems);
  return problems;
}

function main(args) {
  const problems = checkDeploy(args[0] ? path.resolve(args[0]) : DEFAULT_FOLDER);
  const summary = "3 files checked";
  if (problems.length === 0) {
    console.log(summary);
    return 0;
  }
  for (const problem of problems) console.error(problem);
  console.error(`${summary}, ${plural(problems.length, "problem")}`);
  return 1;
}

if (isEntryPoint(import.meta.url)) process.exitCode = main(process.argv.slice(2));
