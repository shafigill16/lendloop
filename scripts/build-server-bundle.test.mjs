import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { buildServerBundle, defaultOutDir, main } from "./build-server-bundle.mjs";
import { MAX_PROVISION_BYTES } from "./check-deploy.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SCRIPT = path.join(ROOT, "scripts", "build-server-bundle.mjs");
const REAL_DEPLOY = path.join(ROOT, "deploy");
const REAL_WORKFLOWS = path.join(ROOT, "n8n", "workflows");

let work;
beforeEach(() => {
  work = mkdtempSync(path.join(tmpdir(), "lendloop-bundle-"));
});
afterEach(() => {
  rmSync(work, { recursive: true, force: true });
});

// Every file under a folder, as forward-slash paths relative to it, sorted.
function listFiles(folder, prefix = "") {
  return readdirSync(folder, { withFileTypes: true })
    .flatMap((entry) =>
      entry.isDirectory()
        ? listFiles(path.join(folder, entry.name), `${prefix}${entry.name}/`)
        : [`${prefix}${entry.name}`],
    )
    .sort();
}

const hashOf = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");
const put = (folder, name, text) => {
  mkdirSync(path.dirname(path.join(folder, name)), { recursive: true });
  writeFileSync(path.join(folder, name), text);
};

// Source folders for a build: the three files of the deploy folder and two workflows, with things beside
// them that must never reach the instance. The workflow files hold only placeholders, as the real ones do.
function sources({ provision = "#!/bin/bash\necho provision\n" } = {}) {
  const deployDir = path.join(work, "deploy");
  const workflowsDir = path.join(work, "workflows");
  put(deployDir, "docker-compose.yml", "services: {}\n");
  put(deployDir, "Caddyfile", "n8n.example.test {\n}\n");
  put(deployDir, "provision.sh", provision);
  put(deployDir, ".env", "POSTGRES_PASSWORD=do-not-copy\n");
  put(deployDir, ".env.local", "X=do-not-copy\n");
  put(deployDir, "node_modules/left-pad/index.js", "module.exports = 1;\n");
  put(deployDir, "notes.txt", "scratch\n");
  put(deployDir, "docker-compose.override.yml", "services: {}\n");
  put(workflowsDir, "alpha.json", '{"id":"a","url":"__LENDLOOP_API_URL__"}\n');
  put(workflowsDir, "beta.json", '{"id":"b"}\n');
  put(workflowsDir, ".env", "X=do-not-copy\n");
  put(workflowsDir, "README.md", "not a workflow\n");
  put(workflowsDir, "old/gamma.json", '{"id":"g"}\n');
  return { deployDir, workflowsDir };
}

const build = (outDir, options) => buildServerBundle({ outDir, ...sources(options) });

describe("buildServerBundle", () => {
  test("copies the compose file, the Caddyfile, the script and the workflows, and nothing else", async () => {
    const outDir = path.join(work, "out");

    const written = await build(outDir);

    const expected = ["Caddyfile", "docker-compose.yml", "provision.sh", "workflows/alpha.json", "workflows/beta.json"];
    expect(written).toEqual(expected);
    expect(listFiles(outDir)).toEqual(expected);
  });

  test("a .env, node_modules or any other file beside the sources is not copied", async () => {
    const outDir = path.join(work, "out");

    await build(outDir);

    const everything = listFiles(outDir).join("\n");
    for (const left of [".env", "node_modules", "notes.txt", "override", "README", "gamma"]) {
      expect(everything).not.toContain(left);
    }
    expect(JSON.stringify(listFiles(outDir))).not.toMatch(/do-not-copy/);
    for (const file of listFiles(outDir)) {
      expect(readFileSync(path.join(outDir, file), "utf8")).not.toContain("do-not-copy");
    }
  });

  test("the copies are the sources, byte for byte", async () => {
    const outDir = path.join(work, "out");
    const { deployDir, workflowsDir } = sources();

    await buildServerBundle({ outDir, deployDir, workflowsDir });

    for (const name of ["docker-compose.yml", "Caddyfile", "provision.sh"]) {
      expect(hashOf(path.join(outDir, name))).toBe(hashOf(path.join(deployDir, name)));
    }
    expect(hashOf(path.join(outDir, "workflows", "alpha.json"))).toBe(hashOf(path.join(workflowsDir, "alpha.json")));
  });

  test("makes line ends plain, so a checkout with Windows line ends builds the same bundle", async () => {
    const outDir = path.join(work, "out");
    const { deployDir, workflowsDir } = sources();
    writeFileSync(path.join(deployDir, "provision.sh"), "#!/bin/bash\r\nset -e\r\necho one\r\n");
    writeFileSync(path.join(deployDir, "Caddyfile"), "a {\r\n\tb\r\n}\r\n");
    writeFileSync(path.join(workflowsDir, "alpha.json"), '{\r\n  "id": "a"\r\n}\r\n');

    await buildServerBundle({ outDir, deployDir, workflowsDir });

    expect(readFileSync(path.join(outDir, "provision.sh"), "utf8")).toBe("#!/bin/bash\nset -e\necho one\n");
    expect(readFileSync(path.join(outDir, "Caddyfile"), "utf8")).toBe("a {\n\tb\n}\n");
    expect(readFileSync(path.join(outDir, "workflows", "alpha.json"), "utf8")).toBe('{\n  "id": "a"\n}\n');
  });

  test("builds the same bytes every time, so the asset hash (and the user data) only changes with a real change", async () => {
    const first = path.join(work, "first");
    const second = path.join(work, "second");

    await build(first);
    await new Promise((resolve) => setTimeout(resolve, 20));
    await build(second);

    expect(listFiles(second)).toEqual(listFiles(first));
    for (const file of listFiles(first)) {
      expect(hashOf(path.join(second, file))).toBe(hashOf(path.join(first, file)));
    }
  });

  test("building again into the same folder replaces it, and leaves nothing from before", async () => {
    const outDir = path.join(work, "out");
    const { deployDir, workflowsDir } = sources();
    await buildServerBundle({ outDir, deployDir, workflowsDir });
    rmSync(path.join(workflowsDir, "beta.json"));
    writeFileSync(path.join(deployDir, "Caddyfile"), "changed\n");

    const written = await buildServerBundle({ outDir, deployDir, workflowsDir });

    expect(written).toEqual(["Caddyfile", "docker-compose.yml", "provision.sh", "workflows/alpha.json"]);
    expect(listFiles(outDir)).toEqual(written);
    expect(readFileSync(path.join(outDir, "Caddyfile"), "utf8")).toBe("changed\n");
  });

  test("an empty folder, or one that is not there yet, is fine", async () => {
    const empty = path.join(work, "empty");
    mkdirSync(empty);
    await expect(build(empty)).resolves.toHaveLength(5);
    await expect(build(path.join(work, "deep", "er", "out"))).resolves.toHaveLength(5);
  });

  test("returns paths with forward slashes, relative to the folder, in order", async () => {
    const written = await build(path.join(work, "out"));
    expect(written).toEqual([...written].sort());
    for (const file of written) expect(file).not.toMatch(/^[/\\]|\\|^[A-Za-z]:/);
  });

  describe("refuses to clear a folder that is not a bundle", () => {
    test("one that holds any other file, which stays where it is", async () => {
      const outDir = path.join(work, "precious");
      put(outDir, "keep-me.txt", "mine\n");

      await expect(build(outDir)).rejects.toThrow(/keep-me\.txt/);

      expect(readFileSync(path.join(outDir, "keep-me.txt"), "utf8")).toBe("mine\n");
      expect(listFiles(outDir)).toEqual(["keep-me.txt"]);
    });

    test("one that holds another folder beside the bundle's own", async () => {
      const outDir = path.join(work, "precious");
      put(outDir, "provision.sh", "old\n");
      put(outDir, "src/index.ts", "export {};\n");

      await expect(build(outDir)).rejects.toThrow(/src/);

      expect(existsSync(path.join(outDir, "src", "index.ts"))).toBe(true);
      expect(readFileSync(path.join(outDir, "provision.sh"), "utf8")).toBe("old\n");
    });

    test("a folder that is really a file", async () => {
      const outDir = path.join(work, "a-file");
      writeFileSync(outDir, "x");
      await expect(build(outDir)).rejects.toThrow(/not a folder|directory/i);
    });

    test("the folder the sources are in", async () => {
      const { deployDir, workflowsDir } = sources();
      await expect(buildServerBundle({ outDir: deployDir, deployDir, workflowsDir })).rejects.toThrow(/source/i);
      expect(readFileSync(path.join(deployDir, "docker-compose.yml"), "utf8")).toBe("services: {}\n");
    });

    test("a folder that holds the sources", async () => {
      const { deployDir, workflowsDir } = sources();
      await expect(buildServerBundle({ outDir: work, deployDir, workflowsDir })).rejects.toThrow(/source/i);
      expect(existsSync(path.join(deployDir, "docker-compose.yml"))).toBe(true);
    });

    test("no folder given", async () => {
      await expect(buildServerBundle({})).rejects.toThrow(/outDir/);
    });
  });

  describe("refuses a bundle the instance could not use, before it touches the folder", () => {
    const untouched = (outDir) => {
      expect(readFileSync(path.join(outDir, "provision.sh"), "utf8")).toBe("previous build\n");
      expect(listFiles(outDir)).toEqual(["provision.sh"]);
    };
    const previousBuild = () => {
      const outDir = path.join(work, "out");
      put(outDir, "provision.sh", "previous build\n");
      return outDir;
    };

    test("a script too big for the user data, saying how big and what the limit is", async () => {
      const outDir = previousBuild();
      const provision = `#!/bin/bash\n# ${"x".repeat(MAX_PROVISION_BYTES)}\n`;

      let error;
      try {
        await build(outDir, { provision });
      } catch (caught) {
        error = caught;
      }

      expect(error.message).toMatch(/provision\.sh/);
      expect(error.message).toContain(String(MAX_PROVISION_BYTES));
      expect(error.message).toContain(String(Buffer.byteLength(provision)));
      expect(error.message).toMatch(/user data/);
      untouched(outDir);
    });

    test("a script of exactly the limit is accepted", async () => {
      const head = "#!/bin/bash\n# ";
      const provision = `${head}${"x".repeat(MAX_PROVISION_BYTES - head.length - 1)}\n`;
      expect(Buffer.byteLength(provision)).toBe(MAX_PROVISION_BYTES);
      await expect(build(path.join(work, "out"), { provision })).resolves.toContain("provision.sh");
    });

    test("the size is counted with plain line ends, as the instance will get it", async () => {
      const line = `# ${"x".repeat(78)}\n`;
      const lines = Math.floor(MAX_PROVISION_BYTES / line.length);
      const provision = line.repeat(lines).replaceAll("\n", "\r\n");
      expect(Buffer.byteLength(provision)).toBeGreaterThan(MAX_PROVISION_BYTES);
      await expect(build(path.join(work, "out"), { provision })).resolves.toContain("provision.sh");
    });

    test.each(["docker-compose.yml", "Caddyfile", "provision.sh"])("a missing %s", async (name) => {
      const outDir = previousBuild();
      const { deployDir, workflowsDir } = sources();
      rmSync(path.join(deployDir, name));

      await expect(buildServerBundle({ outDir, deployDir, workflowsDir })).rejects.toThrow(new RegExp(name.replace(".", "\\.")));

      expect(existsSync(path.join(outDir, "provision.sh"))).toBe(true);
    });

    test("no workflow files at all", async () => {
      const outDir = previousBuild();
      const { deployDir, workflowsDir } = sources();
      rmSync(workflowsDir, { recursive: true });
      mkdirSync(workflowsDir);
      writeFileSync(path.join(workflowsDir, "README.md"), "none\n");

      await expect(buildServerBundle({ outDir, deployDir, workflowsDir })).rejects.toThrow(/workflow/i);

      untouched(outDir);
    });

    test("a workflow folder that is not there", async () => {
      const outDir = previousBuild();
      const { deployDir } = sources();
      await expect(buildServerBundle({ outDir, deployDir, workflowsDir: path.join(work, "gone") })).rejects.toThrow(/workflow/i);
      untouched(outDir);
    });

    test("a workflow that is not JSON, naming the file", async () => {
      const outDir = previousBuild();
      const { deployDir, workflowsDir } = sources();
      writeFileSync(path.join(workflowsDir, "beta.json"), "{ nope");

      await expect(buildServerBundle({ outDir, deployDir, workflowsDir })).rejects.toThrow(/beta\.json/);

      untouched(outDir);
    });
  });

  test("the real sources build into a bundle that holds the three workflows and fits the user data", async () => {
    const outDir = path.join(work, "real");

    const written = await buildServerBundle({ outDir });

    expect(written).toEqual([
      "Caddyfile",
      "docker-compose.yml",
      "provision.sh",
      "workflows/error-reporter.json",
      "workflows/loan-notification.json",
      "workflows/overdue-reminders.json",
    ]);
    expect(statSync(path.join(outDir, "provision.sh")).size).toBeLessThanOrEqual(MAX_PROVISION_BYTES);
    expect(readFileSync(path.join(outDir, "provision.sh"), "utf8").startsWith("#!/bin/bash\n")).toBe(true);
    for (const file of written.filter((name) => name.startsWith("workflows/"))) {
      expect(JSON.parse(readFileSync(path.join(outDir, file), "utf8")).id).toMatch(/^lendloop/);
    }
    // The real workflows are the files in n8n/workflows, with their placeholders still in them.
    for (const name of readdirSync(REAL_WORKFLOWS).filter((file) => file.endsWith(".json"))) {
      expect(readFileSync(path.join(outDir, "workflows", name), "utf8")).toContain("__");
    }
    expect(readFileSync(path.join(outDir, "docker-compose.yml"), "utf8")).toBe(
      readFileSync(path.join(REAL_DEPLOY, "docker-compose.yml"), "utf8").replaceAll("\r\n", "\n"),
    );
  });
});

describe("the default folder", () => {
  test("is dist/server-bundle at the root of the repo, where infra/bin/lendloop.ts looks for it", () => {
    expect(defaultOutDir()).toBe(path.join(ROOT, "dist", "server-bundle"));
  });
});

describe("main", () => {
  const capture = () => {
    const lines = { out: [], err: [] };
    return { lines, log: (line) => lines.out.push(line), warn: (line) => lines.err.push(line) };
  };

  test("checks the deploy folder, builds the bundle and lists what it wrote", async () => {
    const outDir = path.join(work, "out");
    const { lines, log, warn } = capture();

    const code = await main(["--out", outDir], { log, warn });

    expect(code).toBe(0);
    expect(lines.err).toEqual([]);
    expect(lines.out.join("\n")).toContain("provision.sh");
    expect(lines.out.join("\n")).toContain("workflows/loan-notification.json");
    expect(existsSync(path.join(outDir, "Caddyfile"))).toBe(true);
  });

  test("builds nothing when the deploy folder breaks a rule, and says which", async () => {
    const outDir = path.join(work, "out");
    const deployDir = path.join(work, "bad-deploy");
    for (const name of ["Caddyfile", "provision.sh"]) put(deployDir, name, readFileSync(path.join(REAL_DEPLOY, name), "utf8"));
    const { lines, log, warn } = capture();

    const code = await main(["--out", outDir], { deployDir, log, warn });

    expect(code).toBe(1);
    expect(lines.err.join("\n")).toMatch(/docker-compose\.yml/);
    expect(existsSync(outDir)).toBe(false);
  });

  test("refuses a folder that is not a bundle and says so", async () => {
    const outDir = path.join(work, "precious");
    put(outDir, "keep-me.txt", "mine\n");
    const { lines, log, warn } = capture();

    const code = await main(["--out", outDir], { log, warn });

    expect(code).toBe(1);
    expect(lines.err.join("\n")).toMatch(/keep-me\.txt/);
    expect(existsSync(path.join(outDir, "keep-me.txt"))).toBe(true);
  });

  test.each([[["--bogus"]], [["--out"]], [["extra"]]])("rejects the arguments %j with a usage line", async (args) => {
    const { lines, log, warn } = capture();
    const code = await main(args, { log, warn });
    expect(code).toBe(1);
    expect(lines.err.join("\n")).toMatch(/Usage: node scripts\/build-server-bundle\.mjs/);
  });
});

describe("the command", () => {
  test("builds the bundle where --out says and exits 0", () => {
    const outDir = path.join(work, "cli-out");
    const result = spawnSync(process.execPath, [SCRIPT, "--out", outDir], { encoding: "utf8" });
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(listFiles(outDir)).toContain("workflows/error-reporter.json");
  });

  test("exits 1 on an argument it does not know", () => {
    const result = spawnSync(process.execPath, [SCRIPT, "--nope"], { encoding: "utf8" });
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/Usage/);
  });
});
