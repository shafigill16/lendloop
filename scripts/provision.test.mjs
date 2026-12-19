import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import {
  SECRET_KEYS,
  WORKFLOW_IDS,
  WORKFLOW_TOKENS,
  credentialRecords,
  parseEnv,
  renderWorkflow,
  workflowSettings,
} from "./automation.mjs";
import { buildServerBundle } from "./build-server-bundle.mjs";

// deploy/provision.sh is what an instance runs at first boot, as root, with the secrets of the whole app in
// reach, and it can format a disk. It cannot be run for real here, so these tests run it in a scratch folder
// with a stand-in for everything that needs a real instance (scripts/provision-harness.sh). What they pin:
// the data volume is formatted only when nothing says it holds data, a secret never reaches an argument or the
// output, the parameters are read by the path WITH its trailing slash, and the workflows and credentials
// the script imports are the ones the local setup script imports.

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const PROVISION = path.join(ROOT, "deploy", "provision.sh");
const COMPOSE = path.join(ROOT, "deploy", "docker-compose.yml");
const HARNESS = path.join(ROOT, "scripts", "provision-harness.sh");
const REAL_WORKFLOWS = path.join(ROOT, "n8n", "workflows");

const script = () => readFileSync(PROVISION, "utf8");
const posix = (file) => file.replace(/\\/g, "/");
const hex = (pair) => pair.repeat(32);

// The values the stand-in Parameter Store holds. Made up and low in entropy on purpose.
const SECRETS = {
  POSTGRES_PASSWORD: hex("11"),
  N8N_ENCRYPTION_KEY: hex("22"),
  N8N_RUNNERS_AUTH_TOKEN: hex("33"),
  LENDLOOP_TO_N8N_SECRET: hex("ab"),
  N8N_TO_LENDLOOP_SECRET: hex("cd"),
};
const SETTINGS = {
  LENDLOOP_API_URL: "https://example-deployment-123.convex.site",
  EMAIL_FROM: "LendLoop <notifications@lendloop.test>",
  OPERATOR_EMAIL: "operator@lendloop.test",
};
const PARAMETERS = { ...SECRETS, ...SETTINGS };
const DEVICE = "nvme-Amazon_Elastic_Block_Store_vol0123456789abcdef0";

describe("deploy/provision.sh as text", () => {
  test("reads the parameters that the live-secrets command writes, and no others", () => {
    const names = script().match(/^NAMES="([^"]*)"$/m)?.[1].split(/\s+/);
    expect(names).toEqual([...SECRET_KEYS, ...WORKFLOW_TOKENS]);
  });

  test("imports each workflow in n8n/workflows, the error workflow first, and publishes the three by their ids", () => {
    const files = script().match(/^for f in ([^;]+); do$/m)?.[1].split(/\s+/);
    const onDisk = readdirSync(REAL_WORKFLOWS).filter((name) => name.endsWith(".json"));
    expect([...files].sort()).toEqual(onDisk.map((name) => name.replace(/\.json$/, "")).sort());
    expect(JSON.parse(readFileSync(path.join(REAL_WORKFLOWS, `${files[0]}.json`), "utf8")).id).toBe(WORKFLOW_IDS.errors);

    const ids = script().match(/^for id in ([^;]+); do$/m)?.[1].split(/\s+/);
    expect(ids).toEqual([WORKFLOW_IDS.errors, WORKFLOW_IDS.notify, WORKFLOW_IDS.remind]);
  });

  test(".env gets exactly the variables the compose file reads, which are all parameters, and no other", () => {
    const names = script().match(/^NAMES="([^"]*)"$/m)[1].split(/\s+/);
    const written = script().match(/^ENV_NAMES="([^"]*)"$/m)?.[1].split(/\s+/);
    const used = new Set(
      [...readFileSync(COMPOSE, "utf8").replace(/(^|\s)#.*$/gm, "").matchAll(/\$\{([A-Z][A-Z0-9_]*)/g)].map((m) => m[1]),
    );
    expect(used.size).toBeGreaterThan(0);
    expect([...written].sort()).toEqual([...used].sort());
    for (const name of written) expect(names).toContain(name);
    // The signing secrets, the operator's address, the sender and the API address are not among them.
    for (const name of ["LENDLOOP_TO_N8N_SECRET", "N8N_TO_LENDLOOP_SECRET", "OPERATOR_EMAIL", "EMAIL_FROM", "LENDLOOP_API_URL"]) {
      expect(written).not.toContain(name);
    }
  });

  test("pins the Compose plugin by version and by checksum", () => {
    expect(script()).toMatch(/^COMPOSE_VERSION=v\d+\.\d+\.\d+$/m);
    expect(script()).toMatch(/^COMPOSE_SHA256=[0-9a-f]{64}$/m);
    expect(script()).toMatch(/docker-compose-linux-aarch64/);
  });

  test("never turns tracing on, and says so", () => {
    expect(script()).not.toMatch(/^\s*set\s+-[a-zA-Z]*x/m);
    expect(script()).toMatch(/^set \+x$/m);
  });

  test("starts with the shebang, and is plain text with plain line ends", () => {
    expect(script().startsWith("#!/bin/bash\n")).toBe(true);
    expect(script()).not.toContain("\r");
  });
});

// ---- running it -------------------------------------------------------------------------------------

// The bash to run the script with. On Windows that is Git Bash, never the WSL launcher that a bare "bash"
// finds first (it would run in another file system). Nothing here runs when there is no usable bash.
function findBash() {
  const candidates =
    process.platform === "win32"
      ? ["C:\\Program Files\\Git\\bin\\bash.exe", "C:\\Program Files\\Git\\usr\\bin\\bash.exe"]
      : ["bash"];
  for (const candidate of candidates) {
    const probe = spawnSync(candidate, ["-c", 'echo "${BASH_VERSINFO[0]} $(uname -s)"'], { encoding: "utf8" });
    if (probe.status !== 0) continue;
    const [major, kernel] = probe.stdout.trim().split(" ");
    if (Number(major) >= 5 && (process.platform !== "win32" || /MINGW|MSYS/.test(kernel))) return candidate;
  }
  return null;
}
const BASH = findBash();

function childEnv(extra) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toLowerCase() !== "path"));
  const gitTools = process.platform === "win32" ? ["C:\\Program Files\\Git\\usr\\bin", "C:\\Program Files\\Git\\mingw64\\bin"] : [];
  env.PATH = [...gitTools, process.env.PATH ?? ""].join(path.delimiter);
  return { ...env, ...extra };
}

// Runs bash and answers when it is done: { status, stdout, stderr }. Started one after the other each of
// these takes a second or more on Windows, so the scenarios below run side by side.
function runBash(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(BASH, args, { env, windowsHide: true });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk) => (stderr += chunk));
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("the script ran for more than a minute"));
    }, 60_000);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    });
  });
}

vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });

describe.skipIf(!BASH)("deploy/provision.sh, run with stand-ins for the instance", () => {
  let work;
  let bundle;
  beforeAll(async () => {
    work = mkdtempSync(path.join(tmpdir(), "lendloop-provision-"));
    bundle = path.join(work, "bundle");
    await buildServerBundle({ outDir: bundle });
  });
  afterAll(() => {
    rmSync(work, { recursive: true, force: true });
  });

  let counter = 0;
  // Runs the script once. `parameters` is what Parameter Store holds (a name is dropped when its value is
  // undefined), `stub` the STUB_* settings of the harness, `userData: false` runs it as a later run by hand
  // would, with none of the variables the user data exports, and `sandbox` runs it again in the same place.
  async function provision({ parameters = PARAMETERS, stub = {}, userData = true, userDataEnv = {}, sandbox, device = true, deviceReadsAs = "random", containerFiles = {} } = {}) {
    const home = sandbox ?? path.join(work, `run-${++counter}`);
    for (const [name, text] of Object.entries(containerFiles)) {
      mkdirSync(path.dirname(path.join(home, "container", name)), { recursive: true });
      writeFileSync(path.join(home, "container", name), text);
    }
    const rootDir = path.join(home, "root");
    mkdirSync(path.join(rootDir, "dev", "disk", "by-id"), { recursive: true });
    // A new encrypted volume is not zero-filled: on the real instance its first 4096 bytes read as zeros and the
    // rest of the first megabyte as random-looking bytes, with no signature of any kind. The script never reads
    // the contents (it asks blkid, wipefs and lsblk), and a test that did would refuse to format such a volume.
    const contents = deviceReadsAs === "zeros" ? Buffer.alloc(1024 * 1024) : Buffer.concat([Buffer.alloc(4096), randomBytes(1024 * 1024 - 4096)]);
    if (device) writeFileSync(path.join(rootDir, "dev", "disk", "by-id", DEVICE), contents);
    const lines = Object.entries(parameters)
      .filter(([, value]) => value !== undefined)
      .map(([name, value]) => `/lendloop/n8n/${name}\t${value}`);
    writeFileSync(path.join(home, "params.tsv"), `${lines.join("\n")}\n`);
    const exported = userData
      ? {
          BUNDLE_S3_URI: "s3://example-assets-bucket/0123abcd.zip",
          AWS_REGION: "us-east-1",
          PARAMETER_PATH: "/lendloop/n8n/",
          DATA_VOLUME_ID: "vol-0123456789abcdef0",
          ...userDataEnv,
        }
      : {};
    const result = await runBash(
      [posix(HARNESS)],
      childEnv({
        SANDBOX: posix(home),
        SCRIPT: posix(PROVISION),
        BUNDLE_DIR: posix(bundle),
        LENDLOOP_ROOT: posix(rootDir),
        ...exported,
        ...stub,
      }),
    );
    const log = existsSync(path.join(home, "calls.log")) ? readFileSync(path.join(home, "calls.log"), "utf8").split("\n") : [];
    const lastRun = log.slice(log.lastIndexOf("--- run") + 1).filter(Boolean);
    const imports = existsSync(path.join(home, "imports"))
      ? readdirSync(path.join(home, "imports"))
          .sort((a, b) => parseInt(a, 10) - parseInt(b, 10))
          .map((file) => ({
            kind: file.replace(/^\d+-/, "").replace(/\.json$/, ""),
            text: readFileSync(path.join(home, "imports", file), "utf8"),
          }))
      : [];
    return {
      ...result,
      home,
      rootDir,
      output: `${result.stdout}${result.stderr}`,
      calls: lastRun,
      allCalls: log.filter((line) => line && line !== "--- run"),
      imports,
      read: (file) => readFileSync(path.join(rootDir, file), "utf8"),
      has: (file) => existsSync(path.join(rootDir, file)),
      reachedTheEnd: result.stdout.includes("HARNESS: the script ran to its end"),
      called: (pattern) => lastRun.filter((line) => pattern.test(line)),
      index: (pattern) => lastRun.findIndex((line) => pattern.test(line)),
    };
  }

  const DATA = "var/lib/lendloop";
  const APP = "opt/lendloop";
  const allValues = Object.values(PARAMETERS);
  const pinnedVersion = () => script().match(/^COMPOSE_VERSION=v(\S+)$/m)[1];
  const leftInContainer = (run) =>
    existsSync(path.join(run.home, "container", "tmp")) ? readdirSync(path.join(run.home, "container", "tmp")) : [];

  describe("the script's syntax", () => {
    test("is valid bash", () => {
      const result = spawnSync(BASH, ["-n", posix(PROVISION)], { encoding: "utf8", env: childEnv({}) });
      expect(result.stderr).toBe("");
      expect(result.status).toBe(0);
    });
  });

  describe("a first boot, on a data volume with no filesystem", () => {
    let run;
    beforeAll(async () => {
      run = await provision();
    });

    test("runs to its end", () => {
      expect(run.output).not.toMatch(/\bfailed\b/);
      expect(run.status).toBe(0);
      expect(run.reachedTheEnd).toBe(true);
    });

    test("does its work in the order that keeps the data: disk, then Docker, then the containers, then n8n", () => {
      const steps = [
        /^dnf install/,
        /^curl .*docker-compose-linux-aarch64/,
        /^mkfs\.xfs /,
        /^mount /,
        /^systemctl enable --now docker/,
        /^aws s3 cp /,
        /^aws ssm get-parameters-by-path /,
        /^docker compose pull/,
        /^docker compose up -d --wait/,
        /^docker compose exec -T n8n n8n export:credentials/,
        /^docker compose exec -T n8n n8n import:credentials/,
        /^docker compose exec -T n8n n8n import:workflow/,
        /^docker compose exec -T n8n n8n publish:workflow/,
      ];
      const at = steps.map((step) => run.index(step));
      for (const [i, step] of steps.entries()) expect(at[i], `${step} was not run`).toBeGreaterThanOrEqual(0);
      expect(at).toEqual([...at].sort((a, b) => a - b));
    });

    test("formats the data volume once, by its by-id path, and mounts it by its UUID with nofail", () => {
      expect(run.called(/^mkfs\.xfs /)).toHaveLength(1);
      expect(run.called(/^mkfs\.xfs /)[0]).toContain(`/dev/disk/by-id/${DEVICE}`);
      const entries = run.read("etc/fstab").split("\n").filter((line) => line.startsWith("UUID="));
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatch(/^UUID=11111111-2222-3333-4444-555555555555 \S*\/var\/lib\/lendloop auto \S*nofail\S* 0 2$/);
      expect(run.called(/^mount /)).toHaveLength(1);
    });

    test("Docker waits for the data volume to be mounted", () => {
      const dropIn = run.read("etc/systemd/system/docker.service.d/lendloop.conf");
      expect(dropIn).toMatch(/^\[Unit\]$/m);
      expect(dropIn).toMatch(/^RequiresMountsFor=\S*\/var\/lib\/lendloop$/m);
    });

    test("every state of the containers is under the data volume, owned as the images want it", () => {
      for (const dir of ["postgres", "n8n", "caddy/data"]) expect(run.has(`${DATA}/${dir}`), dir).toBe(true);
      expect(run.called(/^install -d -m 700 \S*\/var\/lib\/lendloop\/postgres$/)).toHaveLength(1);
      const owned = run.called(/^chown /);
      expect(owned).toHaveLength(1);
      expect(owned[0]).toMatch(/^chown 1000:1000 \S*\/var\/lib\/lendloop\/n8n$/);
    });

    test("makes a 1 GB swap file and keeps it across reboots", () => {
      expect(run.called(/^dd .*count=1024/)).toHaveLength(1);
      expect(run.called(/^mkswap /)).toHaveLength(1);
      expect(run.called(/^swapon \S*\/swapfile$/)).toHaveLength(1);
      expect(run.read("etc/fstab")).toMatch(/\/swapfile none swap sw 0 0/);
    });

    test("installs Docker, and the Compose plugin of the pinned version, checked against the pinned hash", () => {
      const version = script().match(/^COMPOSE_VERSION=(v\S+)$/m)[1];
      const hash = script().match(/^COMPOSE_SHA256=([0-9a-f]{64})$/m)[1];
      expect(run.called(/^dnf install .*\bdocker\b/)).toHaveLength(1);
      const download = run.called(/^curl /);
      expect(download).toHaveLength(1);
      expect(download[0]).toContain(`https://github.com/docker/compose/releases/download/${version}/docker-compose-linux-aarch64`);
      expect(run.called(/^sha256sum stdin: /)[0]).toMatch(new RegExp(`^sha256sum stdin: ${hash} +\\S+/compose$`));
      expect(run.has("usr/local/lib/docker/cli-plugins/docker-compose")).toBe(true);
    });

    test("downloads the bundle it was told to, and asks for the parameters by the path WITH its trailing slash", () => {
      expect(run.called(/^aws s3 cp /)[0]).toContain("s3://example-assets-bucket/0123abcd.zip");
      const asked = run.called(/^aws ssm get-parameters-by-path /);
      expect(asked).toHaveLength(1);
      expect(asked[0]).toMatch(/--path \/lendloop\/n8n\/ /);
      expect(asked[0]).toContain("--with-decryption");
    });

    test("does not replace the script that is running with the bundle's copy in place, but beside it", () => {
      expect(run.called(/^unzip .*-x provision\.sh/)).toHaveLength(1);
      expect(run.called(/^unzip -p /)).toHaveLength(1);
      expect(statSync(path.join(run.rootDir, APP, "provision.sh")).size).toBeGreaterThan(0);
      expect(run.has(`${APP}/provision.sh.new`)).toBe(false);
    });

    test("writes /opt/lendloop/.env with the three variables the compose file reads and nothing else, private to root", () => {
      const written = run.read(`${APP}/.env`);
      expect(parseEnv(written)).toEqual({
        POSTGRES_PASSWORD: PARAMETERS.POSTGRES_PASSWORD,
        N8N_ENCRYPTION_KEY: PARAMETERS.N8N_ENCRYPTION_KEY,
        N8N_RUNNERS_AUTH_TOKEN: PARAMETERS.N8N_RUNNERS_AUTH_TOKEN,
      });
      // What only provision.sh needs stays in Parameter Store and in its memory: none of it is on the disk.
      for (const name of ["LENDLOOP_TO_N8N_SECRET", "N8N_TO_LENDLOOP_SECRET", "LENDLOOP_API_URL", "EMAIL_FROM", "OPERATOR_EMAIL"]) {
        expect(written).not.toContain(name);
        expect(written).not.toContain(PARAMETERS[name]);
      }
      if (process.platform !== "win32") expect(statSync(path.join(run.rootDir, APP, ".env")).mode & 0o777).toBe(0o600);
      expect(run.has(`${APP}/.env.new`)).toBe(false);
    });

    test("imports the two signing credentials and an empty Resend API credential, exactly as the local script does", () => {
      const imported = run.imports.filter(({ kind }) => kind === "credentials");
      expect(imported).toHaveLength(1);
      expect(JSON.parse(imported[0].text)).toEqual(credentialRecords(PARAMETERS, { resendExists: false }));
    });

    test("imports the workflows with the three placeholders filled in, exactly as the local script does, the error workflow first", () => {
      const imported = run.imports.filter(({ kind }) => kind === "workflow");
      expect(imported).toHaveLength(3);
      const expected = readdirSync(REAL_WORKFLOWS)
        .filter((name) => name.endsWith(".json"))
        .map((name) => renderWorkflow(readFileSync(path.join(REAL_WORKFLOWS, name), "utf8"), workflowSettings(PARAMETERS)));
      const idOf = (text) => JSON.parse(text).id;
      expect(imported.map(({ text }) => idOf(text))).toEqual([WORKFLOW_IDS.errors, WORKFLOW_IDS.notify, WORKFLOW_IDS.remind]);
      for (const { text } of imported) {
        expect(JSON.parse(text)).toEqual(JSON.parse(expected.find((candidate) => idOf(candidate) === idOf(text))));
        expect(text).not.toMatch(/__[A-Z][A-Z0-9_]*__/);
        expect(text).toContain(SETTINGS.LENDLOOP_API_URL);
      }
    });

    test("publishes the three workflows by id, after all of them are in", () => {
      const published = run.called(/publish:workflow/);
      expect(published.map((line) => line.match(/--id=(\S+)/)[1])).toEqual([WORKFLOW_IDS.errors, WORKFLOW_IDS.notify, WORKFLOW_IDS.remind]);
      const lastImport = run.calls.map((line, i) => (/import:workflow/.test(line) ? i : -1)).filter((i) => i >= 0).pop();
      expect(run.index(/publish:workflow/)).toBeGreaterThan(lastImport);
    });

    test("leaves no copy of the credentials or the workflows in the n8n container", () => {
      expect(leftInContainer(run)).toEqual([]);
      // Four copies are written (the credentials and the three workflows), and each is removed by name.
      expect(run.called(/ sh -c umask 077; cat/)).toHaveLength(4);
      expect(run.called(/ rm -f \/tmp\/in-\d+\.json$/)).toHaveLength(4);
    });

    test("never shows a secret or a setting: not in its output, and not on any command line it ran", () => {
      const everything = `${run.output}\n${run.allCalls.join("\n")}`;
      for (const value of allValues) expect(everything).not.toContain(value);
      expect(run.output).not.toMatch(/[0-9a-f]{32}/);
    });

    test("prints no trace of its own commands", () => {
      expect(run.output).not.toMatch(/^\+ /m);
      expect(run.output).toMatch(/lendloop:/);
    });
  });

  describe.concurrent("the data volume", () => {
    test("that already holds a filesystem is mounted and never formatted", async () => {
      const run = await provision({ stub: { STUB_BLKID: "filesystem" } });
      expect(run.status).toBe(0);
      expect(run.called(/^mkfs/)).toEqual([]);
      expect(run.called(/^(wipefs|lsblk) /)).toEqual([]);
      expect(run.called(/^mount /)).toHaveLength(1);
      expect(run.read("etc/fstab")).toContain("UUID=11111111-2222-3333-4444-555555555555");
    });

    test("is probed on the device itself, not from a cache, and its answer is read by exit code", async () => {
      const run = await provision({ stub: { STUB_BLKID: "filesystem" } });
      const probes = run.called(/^blkid /).filter((line) => !line.includes("-s UUID"));
      expect(probes).toHaveLength(1);
      expect(probes[0]).toMatch(/^blkid -p /);
    });

    test("when it cannot be told whether it holds a filesystem, it is not formatted and nothing starts", async () => {
      const run = await provision({ stub: { STUB_BLKID: "error" } });
      expect(run.status).not.toBe(0);
      expect(run.called(/^mkfs/)).toEqual([]);
      expect(run.called(/^mount /)).toEqual([]);
      expect(run.called(/^docker compose up/)).toEqual([]);
      expect(run.output).toMatch(/not formatting/);
    });

    // What a refusal looks like: it says so, and nothing is formatted, mounted or started.
    const refused = (run, why) => {
      expect(run.status).not.toBe(0);
      expect(run.called(/^mkfs/)).toEqual([]);
      expect(run.called(/^mount /)).toEqual([]);
      expect(run.called(/^docker compose up/)).toEqual([]);
      expect(run.reachedTheEnd).toBe(false);
      expect(run.output).toMatch(why);
    };

    test("that is new and encrypted reads as random bytes with no signature, and is formatted (this failed on the real instance)", async () => {
      const run = await provision();
      const device = readFileSync(path.join(run.rootDir, "dev", "disk", "by-id", DEVICE));
      expect(device.subarray(0, 4096).every((byte) => byte === 0)).toBe(true);
      expect(device.subarray(4096).filter((byte) => byte !== 0).length).toBeGreaterThan(1000);
      expect(run.status).toBe(0);
      expect(run.called(/^mkfs\.xfs /)).toHaveLength(1);
      expect(run.called(/^mount /)).toHaveLength(1);
    });

    test("that reads as all zeros is formatted too: what its blocks read as is not what is asked", async () => {
      const run = await provision({ deviceReadsAs: "zeros" });
      expect(run.status).toBe(0);
      expect(run.called(/^mkfs\.xfs /)).toHaveLength(1);
    });

    test("is never judged by comparing its contents with zeros", () => {
      expect(script()).not.toMatch(/\bcmp\b/);
    });

    test("is checked before it is formatted: blkid, then wipefs, then lsblk, then mkfs.xfs, each on the device itself", async () => {
      const run = await provision();
      const at = [/^blkid -p /, /^wipefs /, /^lsblk /, /^mkfs\.xfs /].map((pattern) => run.index(pattern));
      for (const [i, index] of at.entries()) expect(index, `step ${i} was not run`).toBeGreaterThanOrEqual(0);
      expect(at).toEqual([...at].sort((a, b) => a - b));
      const device = new RegExp(`/dev/disk/by-id/${DEVICE}$`);
      expect(run.called(/^wipefs /)).toHaveLength(1);
      expect(run.called(/^wipefs /)[0]).toMatch(/^wipefs --no-act \S+$/);
      expect(run.called(/^wipefs /)[0]).toMatch(device);
      const looks = run.called(/^lsblk /);
      expect(looks).toHaveLength(2);
      for (const look of looks) expect(look).toMatch(device);
      expect(looks.map((look) => look.match(/-o (\w+)/)[1]).sort()).toEqual(["MOUNTPOINT", "TYPE"]);
    });

    test("is formatted without -f, so that mkfs.xfs refuses a filesystem that it can see", async () => {
      const run = await provision();
      const [format] = run.called(/^mkfs\.xfs /);
      expect(format.split(" ").filter((word) => word.startsWith("-"))).toEqual(["-q"]);
    });

    test.each([1, 4, 8])("when blkid exits with %i, which is not \"no signature\", it is not formatted and nothing after it runs", async (code) => {
      const run = await provision({ stub: { STUB_BLKID: `exit:${code}` } });
      refused(run, /not formatting/);
      expect(run.called(/^(wipefs|lsblk) /)).toEqual([]);
    });

    test("when wipefs lists a signature that blkid did not name (a partition table, say), it is not formatted", async () => {
      const run = await provision({ stub: { STUB_WIPEFS: "signature" } });
      refused(run, /signature[^\n]*not formatting/);
      expect(run.output).toContain("gpt");
      expect(run.called(/^lsblk /)).toEqual([]);
    });

    test("when wipefs itself fails, that is not read as \"no signature\": it is not formatted", async () => {
      const run = await provision({ stub: { STUB_WIPEFS: "error" } });
      refused(run, /failed during: data volume/);
      expect(run.output).toMatch(/Device or resource busy/);
    });

    test("with partitions on it is not formatted", async () => {
      const run = await provision({ stub: { STUB_PARTITIONS: "1" } });
      refused(run, /partitions[^\n]*not formatting/);
    });

    test("that something is mounted from is not formatted", async () => {
      const run = await provision({ stub: { STUB_DEV_MOUNTED: "1" } });
      refused(run, /mounted[^\n]*not formatting/);
    });

    test.each(["types", "mountpoint"])("when lsblk fails to answer for its %s, that is not read as \"nothing there\": it is not formatted", async (what) => {
      const run = await provision({ stub: { STUB_LSBLK_FAIL: what } });
      refused(run, /failed during: data volume/);
      expect(run.output).toMatch(/not a block device/);
    });

    test("that mkfs.xfs itself sees a filesystem on is not formatted over (it was asked without -f), and nothing after it runs", async () => {
      const run = await provision({ stub: { STUB_MKFS_SEES_FS: "1" } });
      expect(run.status).not.toBe(0);
      expect(run.called(/^mkfs\.xfs /)).toHaveLength(1);
      expect(run.called(/^mkfs\.xfs /)[0]).not.toMatch(/ -\w*[fC]/);
      expect(run.output).toMatch(/existing filesystem/);
      expect(run.output).toMatch(/failed during: data volume/);
      expect(run.called(/^mount /)).toEqual([]);
      expect(run.called(/^docker compose up/)).toEqual([]);
      expect(run.reachedTheEnd).toBe(false);
    });

    test("that is not there stops the script before anything is formatted or started", async () => {
      const run = await provision({ device: false });
      expect(run.status).not.toBe(0);
      expect(run.called(/^mkfs/)).toEqual([]);
      expect(run.called(/^docker compose up/)).toEqual([]);
      expect(run.output).toContain(DEVICE);
    });

    test("is not mounted twice when it already is", async () => {
      const run = await provision({ stub: { STUB_BLKID: "filesystem", STUB_MOUNTED: "1" } });
      expect(run.status).toBe(0);
      expect(run.called(/^mount /)).toEqual([]);
    });
  });

  describe.concurrent("a second run in the same place", () => {
    test("without the variables of the user data, from what the first run saved: the same work, and nothing doubled", async () => {
      const first = await provision();
      expect(first.status).toBe(0);

      const second = await provision({
        sandbox: first.home,
        userData: false,
        stub: { STUB_BLKID: "filesystem", STUB_MOUNTED: "1", STUB_SWAP_ON: "1", STUB_COMPOSE_VERSION: pinnedVersion() },
      });

      expect(second.status).toBe(0);
      expect(second.reachedTheEnd).toBe(true);
      expect(second.called(/^aws s3 cp /)[0]).toContain("s3://example-assets-bucket/0123abcd.zip");
      expect(second.called(/^aws ssm get-parameters-by-path /)[0]).toMatch(/--path \/lendloop\/n8n\//);
      // Nothing that was done once is done again.
      for (const once of [/^mkfs/, /^wipefs /, /^lsblk /, /^mkswap/, /^curl /, /^mount /, /^dd /]) expect(second.called(once), String(once)).toEqual([]);
      const fstab = first.read("etc/fstab").split("\n");
      expect(fstab.filter((line) => line.startsWith("UUID="))).toHaveLength(1);
      expect(fstab.filter((line) => line.includes("swapfile"))).toHaveLength(1);
      // The settings are read again and the credentials imported again: that is what a run by hand is for.
      expect(second.called(/import:credentials/)).toHaveLength(1);
      expect(second.called(/import:workflow/)).toHaveLength(3);
    });

    test("with nothing exported and nothing saved, says what is missing and does nothing", async () => {
      const run = await provision({ userData: false });
      expect(run.status).not.toBe(0);
      expect(run.output).toMatch(/BUNDLE_S3_URI/);
      expect(run.called(/^dnf|^aws|^docker/)).toEqual([]);
    });

    test("the Compose plugin is not downloaded again when it is already the pinned one", async () => {
      const run = await provision({ stub: { STUB_COMPOSE_VERSION: pinnedVersion() } });
      expect(run.status).toBe(0);
      expect(run.called(/^curl /)).toEqual([]);
    });

    test("the Compose plugin is not installed when its checksum does not match, and nothing after it runs", async () => {
      const run = await provision({ stub: { STUB_SHA_FAIL: "1" } });
      expect(run.status).not.toBe(0);
      expect(run.has("usr/local/lib/docker/cli-plugins/docker-compose")).toBe(false);
      expect(run.called(/^docker compose up/)).toEqual([]);
      expect(run.called(/^mkfs/)).toEqual([]);
    });
  });

  describe.concurrent("every network call retries", () => {
    test("the bundle download that fails twice and then works", async () => {
      const run = await provision({ stub: { STUB_S3_FAILS: "2" } });
      expect(run.status).toBe(0);
      expect(run.called(/^aws s3 cp /)).toHaveLength(3);
      expect(run.called(/^sleep /).length).toBeGreaterThanOrEqual(2);
    });

    test("the parameters that cannot be read at all: it stops, and the containers never start", async () => {
      const run = await provision({ stub: { STUB_PARAMS_FAIL: "1" } });
      expect(run.status).not.toBe(0);
      expect(run.called(/^aws ssm get-parameters-by-path /).length).toBeGreaterThan(1);
      expect(run.called(/^docker compose up/)).toEqual([]);
    });

    test("and it says that the read failed, not that a parameter is missing", async () => {
      const run = await provision({ stub: { STUB_PARAMS_FAIL: "1" } });
      expect(run.output).toMatch(/failed during: settings/);
      expect(run.output).not.toMatch(/missing or empty/);
      expect(run.has(`${APP}/.env`)).toBe(false);
    });

    test("a read that fails twice and then works goes on with what it read", async () => {
      const run = await provision({ stub: { STUB_PARAMS_FAILS: "2" } });
      expect(run.status).toBe(0);
      expect(run.called(/^aws ssm get-parameters-by-path /)).toHaveLength(3);
      expect(parseEnv(run.read(`${APP}/.env`)).POSTGRES_PASSWORD).toBe(PARAMETERS.POSTGRES_PASSWORD);
    });

    test("a bundle that never downloads: gives up after a number of tries, and starts nothing", async () => {
      const run = await provision({ stub: { STUB_S3_FAILS: "999" } });
      expect(run.status).not.toBe(0);
      const tries = run.called(/^aws s3 cp /).length;
      expect(tries).toBeGreaterThan(3);
      expect(tries).toBeLessThan(30);
      expect(run.called(/^aws ssm /)).toEqual([]);
      expect(run.called(/^docker compose up/)).toEqual([]);
    });
  });

  describe.concurrent("the path of the parameters", () => {
    test("without its trailing slash is refused before any network call, and says why", async () => {
      const run = await provision({ userDataEnv: { PARAMETER_PATH: "/lendloop/n8n" } });
      expect(run.status).not.toBe(0);
      expect(run.output).toMatch(/end with a slash/);
      expect(run.called(/^(dnf|aws|curl|docker)/)).toEqual([]);
    });

    test("left out of the user data it is /lendloop/n8n/", async () => {
      const run = await provision({ userDataEnv: { PARAMETER_PATH: "" } });
      expect(run.status).toBe(0);
      expect(run.called(/^aws ssm get-parameters-by-path /)[0]).toMatch(/--path \/lendloop\/n8n\/ /);
    });
  });

  describe.concurrent("a parameter that cannot be used stops everything before the containers start", () => {
    const stopped = (run) => {
      expect(run.status).not.toBe(0);
      expect(run.called(/^docker compose up/)).toEqual([]);
      expect(run.has(`${APP}/.env`)).toBe(false);
      for (const value of allValues) expect(run.output).not.toContain(value);
    };

    test.each(Object.keys(PARAMETERS))("%s missing", async (name) => {
      const run = await provision({ parameters: { ...PARAMETERS, [name]: undefined } });
      stopped(run);
      expect(run.output).toContain(name);
    });

    test.each(["POSTGRES_PASSWORD", "OPERATOR_EMAIL"])("%s empty", async (name) => {
      const run = await provision({ parameters: { ...PARAMETERS, [name]: "" } });
      stopped(run);
      expect(run.output).toContain(name);
    });

    test.each([
      ["not hex", "LENDLOOP_TO_N8N_SECRET", "Z".repeat(64)],
      ["upper case hex", "LENDLOOP_TO_N8N_SECRET", "AB".repeat(32)],
      ["too short", "N8N_TO_LENDLOOP_SECRET", "ab".repeat(31)],
      ["too long", "N8N_TO_LENDLOOP_SECRET", "ab".repeat(33)],
    ])("a signing secret that is %s", async (_, name, value) => {
      const run = await provision({ parameters: { ...PARAMETERS, [name]: value } });
      stopped(run);
      expect(run.output).toContain(name);
      expect(run.output).not.toContain(value);
    });

    test.each([
      ["a double quote", 'LendLoop "Loans" <notifications@lendloop.test>'],
      ["a backslash", "LendLoop\\Loans <notifications@lendloop.test>"],
      ["an apostrophe", "LendLoop's <notifications@lendloop.test>"],
    ])("a sender with %s", async (_, value) => {
      const run = await provision({ parameters: { ...PARAMETERS, EMAIL_FROM: value } });
      stopped(run);
      expect(run.output).toContain("EMAIL_FROM");
      expect(run.output).not.toContain(value);
    });

    test("a parameter that is not one of the eight is left alone and never reaches the .env", async () => {
      const run = await provision({ parameters: { ...PARAMETERS, SOMETHING_ELSE: "left-alone-value" } });
      expect(run.status).toBe(0);
      expect(run.read(`${APP}/.env`)).not.toContain("SOMETHING_ELSE");
      expect(run.read(`${APP}/.env`)).not.toContain("left-alone-value");
    });
  });

  describe.concurrent("the workflows that are imported", () => {
    const importedWorkflows = (run) => run.imports.filter(({ kind }) => kind === "workflow").map(({ text }) => JSON.parse(text));

    test("get a sender with an ampersand, a dollar sign and a bracket exactly as it is, not expanded", async () => {
      const from = "Lend & Loop ${HOME} $USER <notifications@lendloop.test>";
      const run = await provision({ parameters: { ...PARAMETERS, EMAIL_FROM: from } });
      expect(run.status).toBe(0);
      const expected = readdirSync(REAL_WORKFLOWS)
        .filter((name) => name.endsWith(".json"))
        .map((name) =>
          JSON.parse(renderWorkflow(readFileSync(path.join(REAL_WORKFLOWS, name), "utf8"), workflowSettings({ ...PARAMETERS, EMAIL_FROM: from }))),
        );
      const got = importedWorkflows(run);
      expect(got).toHaveLength(3);
      for (const workflow of got) expect(workflow).toEqual(expected.find((one) => one.id === workflow.id));
      expect(JSON.stringify(got)).toContain(from);
    });

    test("get the API address without a slash at its end, as the local script does", async () => {
      const run = await provision({ parameters: { ...PARAMETERS, LENDLOOP_API_URL: `${SETTINGS.LENDLOOP_API_URL}///` } });
      expect(run.status).toBe(0);
      const text = JSON.stringify(importedWorkflows(run));
      expect(text).toContain(`${SETTINGS.LENDLOOP_API_URL}/automation/`);
      expect(text).not.toContain(`${SETTINGS.LENDLOOP_API_URL}//`);
    });
  });

  describe.concurrent("the Resend API credential", () => {
    test("is left out of the import when it exists, so the key pasted into it survives", async () => {
      const run = await provision({ stub: { STUB_RESEND_EXISTS: "1" } });
      expect(run.status).toBe(0);
      const [credentials] = run.imports.filter(({ kind }) => kind === "credentials");
      expect(JSON.parse(credentials.text)).toEqual(credentialRecords(PARAMETERS, { resendExists: true }));
      expect(credentials.text).not.toContain("lendloopResend01");
    });

    test("is not guessed at when n8n cannot say: nothing is imported", async () => {
      const run = await provision({ stub: { STUB_EXPORT_BROKEN: "1" } });
      expect(run.status).not.toBe(0);
      expect(run.called(/import:/)).toEqual([]);
      expect(run.output).toMatch(/cannot tell/);
    });
  });

  describe.concurrent("when an import fails", () => {
    test("stops, withholds what n8n said (it can hold the secrets), and still removes the copy in the container", async () => {
      const run = await provision({ stub: { STUB_IMPORT_FAIL: "1" } });
      expect(run.status).not.toBe(0);
      expect(run.output).toMatch(/import:credentials failed/);
      expect(run.output).toMatch(/withheld/);
      for (const value of allValues) expect(run.output).not.toContain(value);
      expect(run.output).not.toContain("cannot import");
      expect(run.called(/publish:workflow/)).toEqual([]);
      expect(leftInContainer(run)).toEqual([]);
    });

    test("a copy that cannot be removed from the container is an error, not a quiet success", async () => {
      const run = await provision({ stub: { STUB_RM_FAIL: "1" } });
      expect(run.status).not.toBe(0);
      expect(run.called(/publish:workflow/)).toEqual([]);
    });
  });

  // The credentials JSON is only ever a file named /tmp/in-*.json in the n8n container. A run that is killed
  // leaves it there with both signing secrets in it, so the next run removes it first, and every way this one
  // ends (an exit, Ctrl-C, a kill) removes it again.
  describe.concurrent("the copy of the credentials in the container", () => {
    const sweeps = (run) => run.called(/rm -f \/tmp\/in-\*\.json/);

    test("left by an earlier run that was killed is removed before anything is imported", async () => {
      const run = await provision({ containerFiles: { "tmp/in-4242.json": "left over from a killed run" } });
      expect(run.status).toBe(0);
      expect(leftInContainer(run)).toEqual([]);
      expect(run.index(/rm -f \/tmp\/in-\*\.json/)).toBeGreaterThanOrEqual(0);
      expect(run.index(/rm -f \/tmp\/in-\*\.json/)).toBeLessThan(run.index(/import:credentials/));
    });

    test("is removed again when the script ends, which a script that failed leaves to this", async () => {
      const run = await provision({ stub: { STUB_RM_FAIL: "1" } });
      expect(run.status).not.toBe(0);
      expect(sweeps(run).length).toBeGreaterThanOrEqual(2);
      expect(leftInContainer(run)).toEqual([]);
    });

    test("is removed again after a script that ends well, and the end still reports success", async () => {
      const run = await provision();
      expect(run.status).toBe(0);
      expect(run.reachedTheEnd).toBe(true);
      expect(sweeps(run).length).toBeGreaterThanOrEqual(2);
    });

    // HUP is what a closed Session Manager window sends to the shell.
    test.each([
      ["TERM", 143],
      ["INT", 130],
      ["HUP", 129],
    ])("a %s during the import ends the script with %i and removes the copy", async (signal, status) => {
      const run = await provision({ stub: { STUB_SIGNAL: signal } });
      expect(run.status).toBe(status);
      expect(run.reachedTheEnd).toBe(false);
      expect(run.called(/publish:workflow/)).toEqual([]);
      expect(sweeps(run).length).toBeGreaterThanOrEqual(2);
      expect(leftInContainer(run)).toEqual([]);
    });

    test("is not swept at all by a script that stopped before the containers were up", async () => {
      const run = await provision({ stub: { STUB_PARAMS_FAIL: "1" } });
      expect(run.status).not.toBe(0);
      expect(sweeps(run)).toEqual([]);
    });
  });

  // LENDLOOP_ROOT moves every path the script touches (the swap file, fstab, the data mount, the bundle). It is
  // there for the tests, so the script honours it only when a second variable says that this is one.
  describe.concurrent("LENDLOOP_ROOT", () => {
    const direct = async (env) => {
      const root = path.join(work, `direct-${++counter}`);
      mkdirSync(root, { recursive: true });
      const result = await runBash(
        [posix(PROVISION)],
        childEnv({ BUNDLE_S3_URI: "", AWS_REGION: "", DATA_VOLUME_ID: "", LENDLOOP_ROOT: posix(root), ...env }),
      );
      return { ...result, output: `${result.stdout}${result.stderr}`, root };
    };

    test("on its own is refused before the script does anything, and says why", async () => {
      const run = await direct({});
      expect(run.status).not.toBe(0);
      expect(run.output).toMatch(/LENDLOOP_ROOT.*tests only/);
      expect(run.output).not.toMatch(/lendloop: /);
      expect(readdirSync(run.root)).toEqual([]);
    });

    test("with the test variable set to nothing is refused too", async () => {
      const run = await direct({ LENDLOOP_TEST_HARNESS: "" });
      expect(run.status).not.toBe(0);
      expect(run.output).toMatch(/LENDLOOP_ROOT.*tests only/);
    });

    test("set to nothing is the same as not set: the script goes on to its own checks", async () => {
      const run = await direct({ LENDLOOP_ROOT: "" });
      expect(run.status).not.toBe(0);
      expect(run.output).not.toMatch(/tests only/);
      expect(run.output).toMatch(/BUNDLE_S3_URI/);
    });

    test("with the test variable as well it is honoured (every harness run does that)", async () => {
      const run = await provision();
      expect(run.status).toBe(0);
      expect(run.has(`${APP}/.env`)).toBe(true);
    });
  });
});
