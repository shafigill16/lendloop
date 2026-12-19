import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { MAX_PROVISION_BYTES, checkDeploy } from "./check-deploy.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SCRIPT = path.join(ROOT, "scripts", "check-deploy.mjs");
const REAL_DEPLOY = path.join(ROOT, "deploy");

// The tags that n8n/docker-compose.yml (the copy that runs on this PC) pins. The deploy compose file must
// use the same ones, because those are the versions the workflows were proven on.
const REFERENCE = `
services:
  postgres:
    image: postgres:17.12-alpine
  n8n:
    image: n8nio/n8n:3.5.5
  runners:
    image: n8nio/runners:3.5.5
`;

const LOGGING = `    logging:
      driver: json-file
      options:
        max-size: "10m"
        max-file: "3"
`;

// A deploy folder that breaks no rule. Each test below breaks exactly one rule in a copy of it. The values
// are made up on purpose: nothing here is a secret.
const CLEAN_COMPOSE = `name: lendloop-n8n

services:
  caddy:
    image: caddy:2.11.9-alpine
    restart: unless-stopped
    mem_limit: 128m
    ports:
      - "80:80"
      - "443:443"
    depends_on:
      n8n:
        condition: service_healthy
    volumes:
      - ./Caddyfile:/etc/caddy/Caddyfile:ro
      - type: bind
        source: /var/lib/lendloop/caddy/data
        target: /data
        bind:
          create_host_path: false
    healthcheck:
      test: ["CMD", "wget", "-q", "--spider", "http://127.0.0.1:2019/config/"]
${LOGGING}
  n8n:
    image: n8nio/n8n:3.5.5
    restart: unless-stopped
    stop_grace_period: 60s
    mem_limit: 1g
    depends_on:
      postgres:
        condition: service_healthy
    environment:
      DB_TYPE: postgresdb
      DB_POSTGRESDB_PASSWORD: "\${POSTGRES_PASSWORD:?missing}"
      N8N_ENCRYPTION_KEY: "\${N8N_ENCRYPTION_KEY:?missing}"
      N8N_SECURE_COOKIE: "true"
      N8N_BLOCK_ENV_ACCESS_IN_NODE: "true"
      N8N_PROXY_HOPS: "1"
      N8N_PROTOCOL: https
      N8N_EDITOR_BASE_URL: https://n8n.shafigill.com/
      N8N_WEBHOOK_URL: https://n8n.shafigill.com/
      N8N_RUNNERS_MODE: external
    volumes:
      - type: bind
        source: /var/lib/lendloop/n8n
        target: /home/node/.n8n
        bind:
          create_host_path: false
${LOGGING}
  runners:
    image: n8nio/runners:3.5.5
    restart: unless-stopped
    mem_limit: 512m
    depends_on:
      n8n:
        condition: service_healthy
    environment:
      N8N_RUNNERS_AUTH_TOKEN: "\${N8N_RUNNERS_AUTH_TOKEN:?missing}"
${LOGGING}
  postgres:
    image: postgres:17.12-alpine
    restart: unless-stopped
    stop_grace_period: 90s
    mem_limit: 384m
    environment:
      POSTGRES_PASSWORD: "\${POSTGRES_PASSWORD:?missing}"
    volumes:
      - type: bind
        source: /var/lib/lendloop/postgres
        target: /var/lib/postgresql/data
        bind:
          create_host_path: false
    healthcheck:
      test: ["CMD", "pg_isready", "-U", "n8n", "-d", "n8n"]
${LOGGING}`;

// Caddy's formatter indents with tabs.
const CLEAN_CADDYFILE = `# the only public door of the host
n8n.shafigill.com {
	encode zstd gzip

	header {
		>Strict-Transport-Security max-age=86400
		>X-Content-Type-Options nosniff
		>Referrer-Policy no-referrer
	}

	request_body /webhook/* {
		max_size 1MB
	}

	@webhook_test path /webhook-test /webhook-test/*
	respond @webhook_test 404

	@webhook_not_post {
		path /webhook /webhook/*
		not method POST
	}
	header @webhook_not_post Allow POST
	respond @webhook_not_post 405

	reverse_proxy n8n:5678
}
`;

const CLEAN_PROVISION = `#!/bin/bash
# Provisioning for the n8n host.
set -Eeuo pipefail
set +x
ENV_NAMES="POSTGRES_PASSWORD N8N_ENCRYPTION_KEY N8N_RUNNERS_AUTH_TOKEN"
PARAMETER_PATH=\${PARAMETER_PATH:-/lendloop/n8n/}
case $PARAMETER_PATH in */) ;; *) echo "the path must end with a slash" >&2; exit 1;; esac
aws ssm get-parameters-by-path --path "$PARAMETER_PATH" --with-decryption --query 'Parameters[].[Name,Value]' --output text
docker compose up -d --wait
`;

let dir;
let reference;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "lendloop-deploy-"));
  reference = path.join(dir, "reference-compose.yml");
  writeFileSync(reference, REFERENCE);
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

// Writes a deploy folder. Each file is given as text, or left out when its value is null.
function deployFolder({ compose = CLEAN_COMPOSE, caddyfile = CLEAN_CADDYFILE, provision = CLEAN_PROVISION } = {}) {
  const folder = path.join(dir, `deploy-${Math.random().toString(16).slice(2)}`);
  mkdirSync(folder);
  const files = { "docker-compose.yml": compose, Caddyfile: caddyfile, "provision.sh": provision };
  for (const [name, text] of Object.entries(files)) {
    if (text !== null) writeFileSync(path.join(folder, name), text);
  }
  return folder;
}

const check = (files) => checkDeploy(deployFolder(files), { referenceCompose: reference });

// The first-boot script that goes with a compose file: the clean one, whose ENV_NAMES line is the variables that this
// compose file reads (those that must not reach a container are another rule).
const provisionFor = (compose) => {
  const used = [...compose.replace(/(^|\s)#.*$/gm, "").matchAll(/\$\{([A-Z][A-Z0-9_]*)/g)].map((match) => match[1]);
  const names = [...new Set(used)].filter((name) => !["LENDLOOP_TO_N8N_SECRET", "N8N_TO_LENDLOOP_SECRET", "OPERATOR_EMAIL", "EMAIL_FROM"].includes(name));
  return CLEAN_PROVISION.replace(/^ENV_NAMES=.*$/m, `ENV_NAMES="${names.join(" ")}"`);
};

// A copy of `text` with `from` replaced by `to`. Fails the test when `from` is not there, so a fixture that
// changed shape cannot leave a test passing for nothing.
function swap(text, from, to) {
  if (!text.includes(from)) throw new Error(`the fixture has no ${JSON.stringify(from)}`);
  return text.replace(from, to);
}

// Changes the text of one service only (from its name to the next service's name), for breaking a rule in
// one service and leaving the others as they are.
function inService(compose, name, change) {
  const header = `\n  ${name}:\n`;
  const at = compose.indexOf(header);
  if (at === -1) throw new Error(`the fixture has no service ${name}`);
  const from = at + 1;
  const after = from + header.length - 1;
  const next = compose.slice(after).search(/\n  [a-z0-9_]+:\n/);
  const to = next === -1 ? compose.length : after + next + 1;
  return compose.slice(0, from) + change(compose.slice(from, to)) + compose.slice(to);
}

describe("a deploy folder that breaks no rule", () => {
  test("passes", () => {
    expect(check({})).toEqual([]);
  });

  test("the real deploy folder passes", () => {
    expect(checkDeploy(REAL_DEPLOY)).toEqual([]);
  });
});

describe("the image tags", () => {
  test.each([
    ["n8n", "n8nio/n8n:3.5.5", "n8nio/n8n:3.5.4"],
    ["runners", "n8nio/runners:3.5.5", "n8nio/runners:3.6.0"],
    ["postgres", "postgres:17.12-alpine", "postgres:17.11-alpine"],
  ])("%s with another tag than the one on this PC", (service, from, to) => {
    const problems = check({ compose: swap(CLEAN_COMPOSE, from, to) });
    expect(problems).toEqual([expect.stringContaining(`${service}: image`)]);
    expect(problems[0]).toMatch(/n8n\/docker-compose\.yml/);
  });

  test("an image with no version, or latest", () => {
    expect(check({ compose: swap(CLEAN_COMPOSE, "caddy:2.11.9-alpine", "caddy") })).toEqual([
      expect.stringContaining("caddy: image"),
    ]);
    expect(check({ compose: swap(CLEAN_COMPOSE, "caddy:2.11.9-alpine", "caddy:latest") })).toEqual([
      expect.stringContaining("caddy: image"),
    ]);
  });
});

describe("one problem for each rule", () => {
  test("env_file", () => {
    const compose = inService(CLEAN_COMPOSE, "n8n", (text) => swap(text, "    restart:", "    env_file: .env\n    restart:"));
    expect(check({ compose })).toEqual([expect.stringMatching(/n8n.*env_file/)]);
  });

  test("a port published by a service other than caddy", () => {
    const compose = inService(CLEAN_COMPOSE, "n8n", (text) => swap(text, "    restart:", '    ports:\n      - "5678:5678"\n    restart:'));
    expect(check({ compose })).toEqual([expect.stringMatching(/n8n.*5678:5678/)]);
  });

  test.each(['"2019:2019"', '"8080:80"', '"443:443/udp"', '"127.0.0.1:80:80"'])(
    "caddy publishing %s besides 80 and 443",
    (port) => {
      const compose = swap(CLEAN_COMPOSE, '      - "443:443"\n', `      - "443:443"\n      - ${port}\n`);
      expect(check({ compose })).toEqual([expect.stringMatching(/caddy.*publishes/)]);
    },
  );

  test.each(["80:80", "443:443"])("caddy not publishing %s", (port) => {
    expect(check({ compose: swap(CLEAN_COMPOSE, `      - "${port}"\n`, "") })).toEqual([
      expect.stringMatching(new RegExp(`caddy.*${port}`)),
    ]);
  });

  test.each(["network_mode: host", "privileged: true", "pid: host"])("%s, which goes round the port rule", (line) => {
    const compose = inService(CLEAN_COMPOSE, "runners", (text) => swap(text, "    restart:", `    ${line}\n    restart:`));
    expect(check({ compose })).toEqual([expect.stringMatching(/runners.*(network_mode|privileged|pid)/)]);
  });

  test("the Docker socket mounted into a container", () => {
    const compose = inService(CLEAN_COMPOSE, "runners", (text) =>
      swap(text, "    restart:", "    volumes:\n      - /var/run/docker.sock:/var/run/docker.sock\n    restart:"),
    );
    expect(check({ compose }).join("\n")).toMatch(/runners.*docker\.sock/);
  });

  test.each([
    ["false in quotes", 'N8N_SECURE_COOKIE: "true"', 'N8N_SECURE_COOKIE: "false"'],
    ["a bare false", 'N8N_SECURE_COOKIE: "true"', "N8N_SECURE_COOKIE: false"],
    ["upper case FALSE", 'N8N_SECURE_COOKIE: "true"', 'N8N_SECURE_COOKIE: "FALSE"'],
    ["0", 'N8N_SECURE_COOKIE: "true"', 'N8N_SECURE_COOKIE: "0"'],
    ["no setting at all", '      N8N_SECURE_COOKIE: "true"\n', ""],
  ])("N8N_SECURE_COOKIE as %s", (_, from, to) => {
    expect(check({ compose: swap(CLEAN_COMPOSE, from, to) })).toEqual([
      expect.stringMatching(/n8n.*N8N_SECURE_COOKIE/),
    ]);
  });

  describe("restart policy, log limits and memory limit", () => {
    test.each(["caddy", "n8n", "runners", "postgres"])("%s without a restart policy", (service) => {
      const compose = inService(CLEAN_COMPOSE, service, (text) => swap(text, "    restart: unless-stopped\n", ""));
      expect(check({ compose })).toEqual([expect.stringMatching(new RegExp(`${service}.*restart`))]);
    });

    test("a restart policy of no", () => {
      const compose = inService(CLEAN_COMPOSE, "runners", (text) => swap(text, "unless-stopped", '"no"'));
      expect(check({ compose })).toEqual([expect.stringMatching(/runners.*restart/)]);
    });

    test.each(["caddy", "n8n", "runners", "postgres"])("%s without a logging block", (service) => {
      const compose = inService(CLEAN_COMPOSE, service, (text) => text.replace(LOGGING, ""));
      expect(check({ compose })).toEqual([expect.stringMatching(new RegExp(`${service}.*log`))]);
    });

    test.each(["max-size", "max-file"])("logging without %s", (key) => {
      const compose = inService(CLEAN_COMPOSE, "runners", (text) =>
        text.replace(new RegExp(`\\s+${key}: "[^"]+"`), ""),
      );
      expect(check({ compose })).toEqual([expect.stringMatching(new RegExp(`runners.*${key}`))]);
    });

    test.each(["caddy", "n8n", "runners", "postgres"])("%s without a memory limit", (service) => {
      const compose = inService(CLEAN_COMPOSE, service, (text) => text.replace(/    mem_limit: \S+\n/, ""));
      expect(check({ compose })).toEqual([expect.stringMatching(new RegExp(`${service}.*mem_limit`))]);
    });
  });

  describe("stop_grace_period of postgres and n8n (a replaced instance is terminated, so a clean stop matters)", () => {
    test.each(["n8n", "postgres"])("%s without one", (service) => {
      const compose = inService(CLEAN_COMPOSE, service, (text) => text.replace(/    stop_grace_period: \S+\n/, ""));
      expect(check({ compose })).toEqual([expect.stringMatching(new RegExp(`${service}.*stop_grace_period`))]);
    });

    test.each(["59s", "30s", "10s", "0s", "1ms", "0.5m"])("n8n with only %s", (value) => {
      const compose = swap(CLEAN_COMPOSE, "stop_grace_period: 60s", `stop_grace_period: ${value}`);
      expect(check({ compose })).toEqual([expect.stringMatching(/n8n.*stop_grace_period/)]);
    });

    test.each(["60s", "1m", "90s", "1m30s", "2m", "0.1h", '"60s"'])("%s is long enough", (value) => {
      const compose = swap(CLEAN_COMPOSE, "stop_grace_period: 60s", `stop_grace_period: ${value}`);
      expect(check({ compose })).toEqual([]);
    });
  });

  describe("everything that must outlive the instance is on the data volume", () => {
    test("a named volume", () => {
      const compose = swap(
        CLEAN_COMPOSE,
        "      - type: bind\n        source: /var/lib/lendloop/postgres\n        target: /var/lib/postgresql/data\n        bind:\n          create_host_path: false\n",
        "      - postgres_data:/var/lib/postgresql/data\n",
      );
      expect(check({ compose }).join("\n")).toMatch(/postgres.*postgres_data/);
    });

    test("a top-level volumes key", () => {
      const compose = `${CLEAN_COMPOSE}\nvolumes:\n  postgres_data:\n`;
      expect(check({ compose })).toEqual([expect.stringMatching(/top-level volumes/)]);
    });

    test.each(["/srv/n8n", "/opt/lendloop/n8n", "/var/lib/other/n8n", "./n8n-data"])(
      "a bind mount of %s, which is not under /var/lib/lendloop/",
      (source) => {
        const compose = swap(CLEAN_COMPOSE, "source: /var/lib/lendloop/n8n", `source: ${source}`);
        expect(check({ compose })).toEqual([expect.stringMatching(new RegExp(`n8n.*${source.replace(/[./]/g, "\\$&")}`))]);
      },
    );

    test("a short-form bind mount outside the data volume", () => {
      const compose = inService(CLEAN_COMPOSE, "runners", (text) =>
        swap(text, "    restart:", "    volumes:\n      - /srv/runner:/data\n    restart:"),
      );
      expect(check({ compose })).toEqual([expect.stringMatching(/runners.*\/srv\/runner/)]);
    });

    // create_host_path: false makes Docker refuse to start a container whose folder is missing (the data volume
    // did not mount) instead of creating the folder on the root disk and starting on empty data.
    describe("a bind under the data volume must refuse to create its folder", () => {
      const LONG_N8N =
        "      - type: bind\n        source: /var/lib/lendloop/n8n\n        target: /home/node/.n8n\n        bind:\n          create_host_path: false\n";

      test("the short form", () => {
        const compose = swap(CLEAN_COMPOSE, LONG_N8N, "      - /var/lib/lendloop/n8n:/home/node/.n8n\n");
        expect(check({ compose })).toEqual([expect.stringMatching(/n8n.*\/var\/lib\/lendloop\/n8n.*create_host_path/)]);
      });

      test("the short form with a mode", () => {
        const compose = swap(CLEAN_COMPOSE, LONG_N8N, "      - /var/lib/lendloop/n8n:/home/node/.n8n:rw\n");
        expect(check({ compose })).toEqual([expect.stringMatching(/n8n.*create_host_path/)]);
      });

      test.each(["true", "True", "yes", "1"])("create_host_path: %s", (value) => {
        const compose = swap(CLEAN_COMPOSE, LONG_N8N, LONG_N8N.replace("create_host_path: false", `create_host_path: ${value}`));
        expect(check({ compose })).toEqual([expect.stringMatching(/n8n.*create_host_path/)]);
      });

      test("the long form with no create_host_path at all, which defaults to creating it", () => {
        const compose = swap(CLEAN_COMPOSE, LONG_N8N, "      - type: bind\n        source: /var/lib/lendloop/n8n\n        target: /home/node/.n8n\n");
        expect(check({ compose })).toEqual([expect.stringMatching(/n8n.*create_host_path/)]);
      });

      test("the long form with a bind section that leaves it out", () => {
        const compose = swap(CLEAN_COMPOSE, LONG_N8N, LONG_N8N.replace("          create_host_path: false\n", "          propagation: rprivate\n"));
        expect(check({ compose })).toEqual([expect.stringMatching(/n8n.*create_host_path/)]);
      });

      test.each(["false", '"false"', "False", "FALSE"])("create_host_path: %s is fine", (value) => {
        const compose = swap(CLEAN_COMPOSE, LONG_N8N, LONG_N8N.replace("create_host_path: false", `create_host_path: ${value}`));
        expect(check({ compose })).toEqual([]);
      });

      test("a bind outside the data volume says that it is outside, not that create_host_path is missing", () => {
        const compose = swap(CLEAN_COMPOSE, LONG_N8N, LONG_N8N.replace("/var/lib/lendloop/n8n", "/srv/n8n"));
        expect(check({ compose })).toEqual([expect.stringMatching(/\/srv\/n8n.*not under/)]);
      });
    });

    test("the Caddyfile from the bundle folder is the one bind mount that may live elsewhere", () => {
      expect(CLEAN_COMPOSE).toContain("./Caddyfile:/etc/caddy/Caddyfile:ro");
      expect(check({})).toEqual([]);
    });
  });

  describe("the compose file is read in the one style this check understands", () => {
    test("a merge key, with the anchor it merges", () => {
      const compose = swap(
        swap(CLEAN_COMPOSE, "services:\n", "x-common: &common\n  restart: unless-stopped\n\nservices:\n"),
        "  runners:\n    image:",
        "  runners:\n    <<: *common\n    image:",
      );
      expect(check({ compose })).toEqual([expect.stringMatching(/merge keys|anchors/)]);
    });

    test("a merge key that brings in an env_file, which is how the other rules would be skirted", () => {
      const compose = inService(CLEAN_COMPOSE, "runners", (text) => swap(text, "    image:", "    <<: *common\n    image:"));
      expect(check({ compose })).toEqual([expect.stringMatching(/merge keys|anchors/)]);
    });

    test("extends", () => {
      const compose = inService(CLEAN_COMPOSE, "runners", (text) => swap(text, "    image:", "    extends:\n      service: n8n\n    image:"));
      expect(check({ compose })).toEqual([expect.stringMatching(/extends/)]);
    });

    test("include", () => {
      expect(check({ compose: `include:\n  - other.yml\n\n${CLEAN_COMPOSE}` })).toEqual([expect.stringMatching(/include/)]);
    });

    test("an anchor on a value, and an alias of it", () => {
      const anchored = inService(CLEAN_COMPOSE, "caddy", (text) => swap(text, "mem_limit: 128m", "mem_limit: &mem 128m"));
      expect(check({ compose: anchored })).toEqual([expect.stringMatching(/anchors/)]);
      const aliased = inService(CLEAN_COMPOSE, "caddy", (text) => swap(text, "mem_limit: 128m", "mem_limit: *mem"));
      expect(check({ compose: aliased })).toEqual([expect.stringMatching(/anchors/)]);
    });

    test("an anchor in a list", () => {
      const compose = inService(CLEAN_COMPOSE, "caddy", (text) => swap(text, '      - "80:80"\n', '      - &http "80:80"\n'));
      expect(check({ compose }).join("\n")).toMatch(/anchors/);
    });

    test("an ampersand or an asterisk inside a quoted value, or a comment, is not an anchor", () => {
      const compose = inService(CLEAN_COMPOSE, "runners", (text) =>
        swap(text, "      N8N_RUNNERS_AUTH_TOKEN:", '      N8N_NOTE: "a&b *c"   # &anchor *alias <<: merge\n      N8N_RUNNERS_AUTH_TOKEN:'),
      );
      expect(check({ compose })).toEqual([]);
    });

    test("the words extends and include inside a value are not the keys", () => {
      const compose = inService(CLEAN_COMPOSE, "runners", (text) =>
        swap(text, "      N8N_RUNNERS_AUTH_TOKEN:", '      N8N_NOTE: "this extends: and include: nothing"\n      N8N_RUNNERS_AUTH_TOKEN:'),
      );
      expect(check({ compose })).toEqual([]);
    });
  });

  describe("the n8n settings that the host depends on", () => {
    test.each([
      ["N8N_BLOCK_ENV_ACCESS_IN_NODE", 'N8N_BLOCK_ENV_ACCESS_IN_NODE: "true"', 'N8N_BLOCK_ENV_ACCESS_IN_NODE: "false"'],
      ["N8N_BLOCK_ENV_ACCESS_IN_NODE", 'N8N_BLOCK_ENV_ACCESS_IN_NODE: "true"', "N8N_BLOCK_ENV_ACCESS_IN_NODE: false"],
      ["N8N_BLOCK_ENV_ACCESS_IN_NODE", '      N8N_BLOCK_ENV_ACCESS_IN_NODE: "true"\n', ""],
      ["N8N_PROXY_HOPS", 'N8N_PROXY_HOPS: "1"', 'N8N_PROXY_HOPS: "2"'],
      ["N8N_PROXY_HOPS", 'N8N_PROXY_HOPS: "1"', 'N8N_PROXY_HOPS: "0"'],
      ["N8N_PROXY_HOPS", '      N8N_PROXY_HOPS: "1"\n', ""],
      ["N8N_PROTOCOL", "N8N_PROTOCOL: https", "N8N_PROTOCOL: http"],
      ["N8N_PROTOCOL", "      N8N_PROTOCOL: https\n", ""],
      ["N8N_EDITOR_BASE_URL", "N8N_EDITOR_BASE_URL: https://n8n.shafigill.com/", "N8N_EDITOR_BASE_URL: http://n8n.shafigill.com/"],
      ["N8N_EDITOR_BASE_URL", "N8N_EDITOR_BASE_URL: https://n8n.shafigill.com/", "N8N_EDITOR_BASE_URL: https://elsewhere.example.test/"],
      ["N8N_EDITOR_BASE_URL", "      N8N_EDITOR_BASE_URL: https://n8n.shafigill.com/\n", ""],
      ["N8N_WEBHOOK_URL", "N8N_WEBHOOK_URL: https://n8n.shafigill.com/", "N8N_WEBHOOK_URL: http://n8n.shafigill.com/"],
      ["N8N_WEBHOOK_URL", "N8N_WEBHOOK_URL: https://n8n.shafigill.com/", "N8N_WEBHOOK_URL: https://elsewhere.example.test/"],
      ["N8N_WEBHOOK_URL", "      N8N_WEBHOOK_URL: https://n8n.shafigill.com/\n", ""],
      ["N8N_RUNNERS_MODE", "N8N_RUNNERS_MODE: external", "N8N_RUNNERS_MODE: internal"],
      ["N8N_RUNNERS_MODE", "      N8N_RUNNERS_MODE: external\n", ""],
    ])("%s broken: %s", (name, from, to) => {
      expect(check({ compose: swap(CLEAN_COMPOSE, from, to) })).toEqual([expect.stringMatching(new RegExp(`n8n.*${name}`))]);
    });

    test("the settings written in the list form are read too", () => {
      const listed = inService(CLEAN_COMPOSE, "n8n", (text) =>
        text.replace(/ {4}environment:\n(?: {6}.*\n)+/, "    environment:\n      - N8N_SECURE_COOKIE=true\n      - N8N_BLOCK_ENV_ACCESS_IN_NODE=false\n"),
      );
      expect(check({ compose: listed }).join("\n")).toMatch(/N8N_BLOCK_ENV_ACCESS_IN_NODE/);
    });
  });

  describe("secrets are interpolated, never written in the file", () => {
    test.each([
      ["N8N_ENCRYPTION_KEY", 'N8N_ENCRYPTION_KEY: "${N8N_ENCRYPTION_KEY:?missing}"', 'N8N_ENCRYPTION_KEY: "literal"'],
      ["N8N_ENCRYPTION_KEY", 'N8N_ENCRYPTION_KEY: "${N8N_ENCRYPTION_KEY:?missing}"', 'N8N_ENCRYPTION_KEY: "${N8N_ENCRYPTION_KEY}"'],
      ["N8N_ENCRYPTION_KEY", 'N8N_ENCRYPTION_KEY: "${N8N_ENCRYPTION_KEY:?missing}"', 'N8N_ENCRYPTION_KEY: "${N8N_ENCRYPTION_KEY:-fallback}"'],
      ["DB_POSTGRESDB_PASSWORD", 'DB_POSTGRESDB_PASSWORD: "${POSTGRES_PASSWORD:?missing}"', "DB_POSTGRESDB_PASSWORD: literal"],
      ["POSTGRES_PASSWORD", 'POSTGRES_PASSWORD: "${POSTGRES_PASSWORD:?missing}"', "POSTGRES_PASSWORD: literal"],
      ["N8N_RUNNERS_AUTH_TOKEN", 'N8N_RUNNERS_AUTH_TOKEN: "${N8N_RUNNERS_AUTH_TOKEN:?missing}"', "N8N_RUNNERS_AUTH_TOKEN: literal"],
    ])("%s written as %s", (name, from, to) => {
      const compose = swap(CLEAN_COMPOSE, from, to);
      const problems = check({ compose, provision: provisionFor(compose) });
      expect(problems).toEqual([expect.stringContaining(name)]);
    });

    test.each(["SOME_API_KEY", "OTHER_SECRET", "ANOTHER_TOKEN", "YET_ANOTHER_PASSWORD", "KEY"])("a new variable called %s with a literal value", (name) => {
      const compose = inService(CLEAN_COMPOSE, "runners", (text) => swap(text, "      N8N_RUNNERS_AUTH_TOKEN:", `      ${name}: literal\n      N8N_RUNNERS_AUTH_TOKEN:`));
      expect(check({ compose })).toEqual([expect.stringContaining(name)]);
    });

    test("names that only look like secrets are left alone", () => {
      const compose = inService(CLEAN_COMPOSE, "runners", (text) =>
        swap(text, "      N8N_RUNNERS_AUTH_TOKEN:", "      KEYBOARD_LAYOUT: us\n      TOKEN_TTL_SECONDS: 60\n      N8N_RUNNERS_AUTH_TOKEN:"),
      );
      expect(check({ compose })).toEqual([]);
    });

    test("the four names that must not reach a container are one problem each, not two", () => {
      const compose = swap(CLEAN_COMPOSE, '      N8N_SECURE_COOKIE: "true"', '      N8N_SECURE_COOKIE: "true"\n      LENDLOOP_TO_N8N_SECRET: "literal"');
      expect(check({ compose })).toEqual([expect.stringContaining("LENDLOOP_TO_N8N_SECRET")]);
    });
  });

  describe("variables that must not reach a container", () => {
    // The signing secrets and the operator's address reach n8n only as encrypted credentials and as text
    // inside the imported workflows, never as a container's environment.
    test.each(["LENDLOOP_TO_N8N_SECRET", "N8N_TO_LENDLOOP_SECRET", "OPERATOR_EMAIL", "EMAIL_FROM"])(
      "%s in the compose file",
      (name) => {
        const compose = swap(CLEAN_COMPOSE, '      N8N_SECURE_COOKIE: "true"', `      N8N_SECURE_COOKIE: "true"\n      ${name}: "\${${name}}"`);
        expect(check({ compose })).toEqual([expect.stringContaining(name)]);
      },
    );
  });

  describe("the Caddyfile", () => {
    test("with no refusal of /webhook-test", () => {
      const caddyfile = swap(CLEAN_CADDYFILE, "\t@webhook_test path /webhook-test /webhook-test/*\n\trespond @webhook_test 404\n\n", "");
      expect(check({ caddyfile })).toEqual([expect.stringContaining("/webhook-test")]);
    });

    test("with the matcher for /webhook-test but nothing that answers it", () => {
      const caddyfile = swap(CLEAN_CADDYFILE, "\trespond @webhook_test 404\n", "");
      expect(check({ caddyfile })).toEqual([expect.stringContaining("/webhook-test")]);
    });

    test("answering /webhook-test with a success", () => {
      const caddyfile = swap(CLEAN_CADDYFILE, "respond @webhook_test 404", "respond @webhook_test 200");
      expect(check({ caddyfile })).toEqual([expect.stringContaining("/webhook-test")]);
    });

    test.each(["403", "404", "410"])("refusing /webhook-test with %s is fine", (status) => {
      const caddyfile = swap(CLEAN_CADDYFILE, "respond @webhook_test 404", `respond @webhook_test ${status}`);
      expect(check({ caddyfile })).toEqual([]);
    });

    test("with only /webhook-test/* and not the path without the slash, still refused", () => {
      const caddyfile = swap(CLEAN_CADDYFILE, "path /webhook-test /webhook-test/*", "path /webhook-test/*");
      expect(check({ caddyfile })).toEqual([]);
    });

    test("with no 405 for the other methods on /webhook/*", () => {
      const caddyfile = swap(
        CLEAN_CADDYFILE,
        "\t@webhook_not_post {\n\t\tpath /webhook /webhook/*\n\t\tnot method POST\n\t}\n\theader @webhook_not_post Allow POST\n\trespond @webhook_not_post 405\n\n",
        "",
      );
      expect(check({ caddyfile })).toEqual([expect.stringContaining("/webhook/*")]);
    });

    test("with a 405 that applies to POST too", () => {
      const caddyfile = swap(CLEAN_CADDYFILE, "\t\tnot method POST\n", "\t\tmethod GET\n");
      expect(check({ caddyfile })).toEqual([expect.stringContaining("/webhook/*")]);
    });

    test("with a 405 matcher that nothing uses", () => {
      const caddyfile = swap(CLEAN_CADDYFILE, "\trespond @webhook_not_post 405\n", "");
      expect(check({ caddyfile })).toEqual([expect.stringContaining("/webhook/*")]);
    });

    // The pin is an allow-list: one site block opened by exactly `n8n.shafigill.com {`, no global option but
    // an email, and no bind, http_port, https_port, auto_https or servers line anywhere. Everything else
    // that can put the editor on plain port 80 is a way round a deny-list and is refused here.
    describe("never serves the editor on plain port 80 (an allow-list)", () => {
      test.each([
        ["an http:// site", `${CLEAN_CADDYFILE}\nhttp://n8n.shafigill.com {\n\treverse_proxy n8n:5678\n}\n`],
        ["a site on :80", `${CLEAN_CADDYFILE}\n:80 {\n\treverse_proxy n8n:5678\n}\n`],
        ["auto_https off", `{\n\tauto_https off\n}\n${CLEAN_CADDYFILE}`],
        ["auto_https disable_redirects", `{\n\tauto_https disable_redirects\n}\n${CLEAN_CADDYFILE}`],
        ["the host with a port on it, n8n.shafigill.com:80", swap(CLEAN_CADDYFILE, "n8n.shafigill.com {", "n8n.shafigill.com:80 {")],
        ["the host with another port on it", swap(CLEAN_CADDYFILE, "n8n.shafigill.com {", "n8n.shafigill.com:8080 {")],
        [
          "a list of addresses with an http:// one in it",
          swap(CLEAN_CADDYFILE, "n8n.shafigill.com {", "n8n.shafigill.com, http://n8n.shafigill.com {"),
        ],
        ["a list of two hosts", swap(CLEAN_CADDYFILE, "n8n.shafigill.com {", "n8n.shafigill.com, lendloop.shafigill.com {")],
        ["an https:// address, a scheme where there should be none", swap(CLEAN_CADDYFILE, "n8n.shafigill.com {", "https://n8n.shafigill.com {")],
        ["a global http_port", `{\n\thttp_port 8080\n}\n${CLEAN_CADDYFILE}`],
        ["a global https_port", `{\n\thttps_port 8443\n}\n${CLEAN_CADDYFILE}`],
        ["a global servers block", `{\n\tservers {\n\t\tprotocols h1\n\t}\n}\n${CLEAN_CADDYFILE}`],
        ["a global option that is not email", `{\n\tadmin off\n}\n${CLEAN_CADDYFILE}`],
        ["email and another global option", `{\n\temail ops@example.com\n\tadmin off\n}\n${CLEAN_CADDYFILE}`],
        ["two global blocks", `{\n\temail ops@example.com\n}\n{\n\temail dev@example.com\n}\n${CLEAN_CADDYFILE}`],
        ["a bind line in the site", swap(CLEAN_CADDYFILE, "\tencode zstd gzip\n", "\tencode zstd gzip\n\tbind 0.0.0.0\n")],
        ["a second site", `${CLEAN_CADDYFILE}\nlendloop.shafigill.com {\n\trespond 200\n}\n`],
        ["a site with no braces, a directive outside any block", `${CLEAN_CADDYFILE}\nreverse_proxy n8n:5678\n`],
        ["no space before the brace", swap(CLEAN_CADDYFILE, "n8n.shafigill.com {", "n8n.shafigill.com{")],
        ["a snippet", `(plain) {\n\trespond 200\n}\n${CLEAN_CADDYFILE}`],
      ])("%s", (_, caddyfile) => {
        expect(check({ caddyfile })).toEqual([expect.stringMatching(/port 80/)]);
      });

      test("the single site written without braces is not the exact site line", () => {
        expect(check({ caddyfile: "n8n.shafigill.com\nreverse_proxy n8n:5678\n" }).join("\n")).toMatch(/port 80/);
      });

      test("an email global option is the one thing allowed in a global block", () => {
        expect(check({ caddyfile: `{\n\temail ops@example.com\n}\n${CLEAN_CADDYFILE}` })).toEqual([]);
      });

      test.each(["bind", "http_port", "https_port", "auto_https", "servers"])("a %s line is refused wherever it is, even in a comment-free block of a site", (word) => {
        const caddyfile = swap(CLEAN_CADDYFILE, "\treverse_proxy n8n:5678\n", `\t${word} x\n\treverse_proxy n8n:5678\n`);
        expect(check({ caddyfile })).toEqual([expect.stringMatching(/port 80/)]);
      });

      test("a comment that mentions http:// does not count", () => {
        const caddyfile = `# never http://n8n.shafigill.com here, nor n8n.shafigill.com:80, nor auto_https off\n${CLEAN_CADDYFILE}`;
        expect(check({ caddyfile })).toEqual([]);
      });

      test("a matcher or a directive with the same word in it is not a bind line", () => {
        const caddyfile = swap(CLEAN_CADDYFILE, "\tencode zstd gzip\n", "\tencode zstd gzip\n\t@bind path /bind /servers\n\trespond @bind 404\n");
        expect(check({ caddyfile })).toEqual([]);
      });

      test("no site for n8n.shafigill.com", () => {
        const caddyfile = swap(CLEAN_CADDYFILE, "n8n.shafigill.com {", "other.example.com {");
        expect(check({ caddyfile })).toEqual([expect.stringContaining("n8n.shafigill.com")]);
      });

      test("no site block at all", () => {
        expect(check({ caddyfile: "# nothing here\n" }).join("\n")).toContain("n8n.shafigill.com");
      });
    });
  });

  describe("the Caddyfile's proxy line, response headers and body cap", () => {
    const HEADERS =
      "\theader {\n\t\t>Strict-Transport-Security max-age=86400\n\t\t>X-Content-Type-Options nosniff\n\t\t>Referrer-Policy no-referrer\n\t}\n\n";
    const BODY = "\trequest_body /webhook/* {\n\t\tmax_size 1MB\n\t}\n\n";
    const PROXY = "\treverse_proxy n8n:5678\n";

    describe("the site block ends with reverse_proxy n8n:5678", () => {
      test("with no proxy line", () => {
        expect(check({ caddyfile: swap(CLEAN_CADDYFILE, PROXY, "") })).toEqual([expect.stringContaining("reverse_proxy n8n:5678")]);
      });

      test.each(["n8n:5679", "n8n:5678/x", "localhost:5678", "postgres:5432"])("pointing at %s", (upstream) => {
        const caddyfile = swap(CLEAN_CADDYFILE, "reverse_proxy n8n:5678", `reverse_proxy ${upstream}`);
        expect(check({ caddyfile })).toEqual([expect.stringContaining("reverse_proxy n8n:5678")]);
      });

      test("with a line after it", () => {
        const caddyfile = swap(CLEAN_CADDYFILE, PROXY, `${PROXY}\trespond 200\n`);
        expect(check({ caddyfile })).toEqual([expect.stringContaining("reverse_proxy n8n:5678")]);
      });

      test("inside another block, where it is not a line of the site's own", () => {
        const caddyfile = swap(CLEAN_CADDYFILE, PROXY, "\thandle {\n\t\treverse_proxy n8n:5678\n\t}\n");
        expect(check({ caddyfile })).toEqual([expect.stringContaining("reverse_proxy n8n:5678")]);
      });
    });

    describe("response headers", () => {
      test.each([
        ["Strict-Transport-Security", "\t\t>Strict-Transport-Security max-age=86400\n"],
        ["X-Content-Type-Options", "\t\t>X-Content-Type-Options nosniff\n"],
        ["Referrer-Policy", "\t\t>Referrer-Policy no-referrer\n"],
      ])("%s left out", (name, line) => {
        expect(check({ caddyfile: swap(CLEAN_CADDYFILE, line, "") })).toEqual([expect.stringContaining(name)]);
      });

      test.each([
        ["max-age=31536000", "a year, which a browser remembers for a year"],
        ["max-age=86401", "a second over the limit"],
        ["max-age=0", "zero, which switches it off"],
        ["max-age=86400; includeSubDomains", "includeSubDomains"],
        ["max-age=86400; preload", "preload"],
        ["includeSubDomains", "no max-age"],
      ])("Strict-Transport-Security %s (%s)", (value) => {
        const caddyfile = swap(CLEAN_CADDYFILE, "max-age=86400", value);
        expect(check({ caddyfile })).toEqual([expect.stringContaining("Strict-Transport-Security")]);
      });

      test.each(["max-age=86400", "max-age=1", "max-age=3600;", '"max-age=86400"'])("Strict-Transport-Security %s is fine", (value) => {
        expect(check({ caddyfile: swap(CLEAN_CADDYFILE, "max-age=86400", value) })).toEqual([]);
      });

      test("X-Content-Type-Options with another value than nosniff", () => {
        expect(check({ caddyfile: swap(CLEAN_CADDYFILE, "nosniff", "sniff") })).toEqual([expect.stringContaining("X-Content-Type-Options")]);
      });

      test("Referrer-Policy with another value than no-referrer", () => {
        expect(check({ caddyfile: swap(CLEAN_CADDYFILE, "no-referrer", "origin") })).toEqual([expect.stringContaining("Referrer-Policy")]);
      });

      test("a header that is deleted instead of set", () => {
        const caddyfile = swap(CLEAN_CADDYFILE, ">X-Content-Type-Options nosniff", "-X-Content-Type-Options");
        expect(check({ caddyfile })).toEqual([expect.stringContaining("X-Content-Type-Options")]);
      });

      test("the headers written one to a line are fine too, and so are those without the defer prefix", () => {
        const caddyfile = swap(
          CLEAN_CADDYFILE,
          HEADERS,
          "\theader Strict-Transport-Security max-age=86400\n\theader >X-Content-Type-Options nosniff\n\theader {\n\t\tReferrer-Policy no-referrer\n\t}\n\n",
        );
        expect(check({ caddyfile })).toEqual([]);
      });

      test("a header block with a match line is for some responses only, so none of its fields counts", () => {
        const caddyfile = swap(CLEAN_CADDYFILE, "\t\t>Referrer-Policy no-referrer\n", "\t\t>Referrer-Policy no-referrer\n\t\tmatch status 200\n");
        expect(check({ caddyfile })).toHaveLength(3);
      });

      test("a header with a path or a named matcher is for some requests only, so it does not count", () => {
        const caddyfile = swap(CLEAN_CADDYFILE, HEADERS, "\theader /webhook/* >Strict-Transport-Security max-age=86400\n\theader @webhook_not_post X-Content-Type-Options nosniff\n\n");
        expect(check({ caddyfile })).toHaveLength(3);
      });

      test("with all three gone it is one line for each", () => {
        expect(check({ caddyfile: swap(CLEAN_CADDYFILE, HEADERS, "") })).toHaveLength(3);
      });

      test("a matcher in a header line is not read as a field", () => {
        const caddyfile = swap(CLEAN_CADDYFILE, HEADERS, "");
        expect(check({ caddyfile }).join("\n")).toContain("Strict-Transport-Security");
        expect(check({ caddyfile }).join("\n")).not.toContain("Allow");
      });
    });

    describe("the body cap on /webhook/*", () => {
      test("left out", () => {
        expect(check({ caddyfile: swap(CLEAN_CADDYFILE, BODY, "") })).toEqual([expect.stringContaining("request_body")]);
      });

      test.each(["2MB", "16MB", "1GB", "1048577", "10MiB"])("max_size %s is over 1 MB", (size) => {
        const caddyfile = swap(CLEAN_CADDYFILE, "max_size 1MB", `max_size ${size}`);
        expect(check({ caddyfile })).toEqual([expect.stringContaining("request_body")]);
      });

      test.each(["1MB", "1MiB", "512KB", "100KB", "1000000", "64 KiB"])("max_size %s is fine", (size) => {
        expect(check({ caddyfile: swap(CLEAN_CADDYFILE, "max_size 1MB", `max_size ${size}`) })).toEqual([]);
      });

      test("a request_body block with no max_size", () => {
        expect(check({ caddyfile: swap(CLEAN_CADDYFILE, "\t\tmax_size 1MB\n", "") })).toEqual([expect.stringContaining("request_body")]);
      });

      test.each(["/other/*", "/webhook-test/*", "/healthz", "/webhook/x"])("a cap on %s only", (matcher) => {
        const caddyfile = swap(CLEAN_CADDYFILE, "request_body /webhook/* {", `request_body ${matcher} {`);
        expect(check({ caddyfile })).toEqual([expect.stringContaining("request_body")]);
      });

      test("a cap on every path (no matcher) covers /webhook/* too and is fine", () => {
        expect(check({ caddyfile: swap(CLEAN_CADDYFILE, "request_body /webhook/* {", "request_body {") })).toEqual([]);
        expect(check({ caddyfile: swap(CLEAN_CADDYFILE, "request_body /webhook/* {", "request_body * {") })).toEqual([]);
      });

      test("a cap on a named matcher that holds /webhook/* is fine, on one that does not it is not", () => {
        const named = swap(CLEAN_CADDYFILE, "request_body /webhook/* {", "request_body @webhook {").replace(
          "\t@webhook_test path",
          "\t@webhook path /webhook /webhook/*\n\t@webhook_test path",
        );
        expect(check({ caddyfile: named })).toEqual([]);
        const wrong = swap(CLEAN_CADDYFILE, "request_body /webhook/* {", "request_body @other {").replace(
          "\t@webhook_test path",
          "\t@other path /other/*\n\t@webhook_test path",
        );
        expect(check({ caddyfile: wrong })).toEqual([expect.stringContaining("request_body")]);
      });
    });

    test("the 404 and the 405 rules still hold with the new lines in the block", () => {
      expect(check({ caddyfile: swap(CLEAN_CADDYFILE, "respond @webhook_test 404", "respond @webhook_test 200") })).toEqual([
        expect.stringContaining("/webhook-test"),
      ]);
      expect(check({ caddyfile: swap(CLEAN_CADDYFILE, "\trespond @webhook_not_post 405\n", "") })).toEqual([
        expect.stringContaining("/webhook/*"),
      ]);
    });
  });

  describe(".env holds exactly the variables that the compose file reads", () => {
    const LINE = 'ENV_NAMES="POSTGRES_PASSWORD N8N_ENCRYPTION_KEY N8N_RUNNERS_AUTH_TOKEN"';

    test("the clean fixture has them", () => {
      expect(CLEAN_PROVISION).toContain(LINE);
      expect(check({})).toEqual([]);
    });

    test("in any order", () => {
      const provision = swap(CLEAN_PROVISION, LINE, 'ENV_NAMES="N8N_RUNNERS_AUTH_TOKEN POSTGRES_PASSWORD N8N_ENCRYPTION_KEY"');
      expect(check({ provision })).toEqual([]);
    });

    test.each(["LENDLOOP_TO_N8N_SECRET", "N8N_TO_LENDLOOP_SECRET", "OPERATOR_EMAIL", "EMAIL_FROM", "LENDLOOP_API_URL"])(
      "%s in it, which nothing in a container reads",
      (name) => {
        const provision = swap(CLEAN_PROVISION, LINE, `ENV_NAMES="POSTGRES_PASSWORD N8N_ENCRYPTION_KEY N8N_RUNNERS_AUTH_TOKEN ${name}"`);
        expect(check({ provision })).toEqual([expect.stringMatching(new RegExp(`ENV_NAMES.*${name}`))]);
      },
    );

    test.each(["POSTGRES_PASSWORD", "N8N_ENCRYPTION_KEY", "N8N_RUNNERS_AUTH_TOKEN"])("%s left out, which the compose file needs", (name) => {
      const kept = ["POSTGRES_PASSWORD", "N8N_ENCRYPTION_KEY", "N8N_RUNNERS_AUTH_TOKEN"].filter((one) => one !== name);
      const provision = swap(CLEAN_PROVISION, LINE, `ENV_NAMES="${kept.join(" ")}"`);
      expect(check({ provision })).toEqual([expect.stringMatching(new RegExp(`ENV_NAMES.*${name}`))]);
    });

    test("a variable that the compose file starts to read", () => {
      const compose = inService(CLEAN_COMPOSE, "runners", (text) =>
        swap(text, "      N8N_RUNNERS_AUTH_TOKEN:", '      N8N_RUNNERS_EXTRA_TOKEN: "${N8N_RUNNERS_EXTRA_TOKEN:?missing}"\n      N8N_RUNNERS_AUTH_TOKEN:'),
      );
      expect(check({ compose })).toEqual([expect.stringMatching(/ENV_NAMES.*N8N_RUNNERS_EXTRA_TOKEN/)]);
      const provision = swap(CLEAN_PROVISION, LINE, 'ENV_NAMES="POSTGRES_PASSWORD N8N_ENCRYPTION_KEY N8N_RUNNERS_AUTH_TOKEN N8N_RUNNERS_EXTRA_TOKEN"');
      expect(check({ compose, provision })).toEqual([]);
    });

    test("a variable that the compose file reads with a default is one too", () => {
      const compose = inService(CLEAN_COMPOSE, "runners", (text) =>
        swap(text, "      N8N_RUNNERS_AUTH_TOKEN:", '      N8N_RUNNERS_LEVEL: "${N8N_RUNNERS_LEVEL:-info}"\n      N8N_RUNNERS_AUTH_TOKEN:'),
      );
      expect(check({ compose })).toEqual([expect.stringMatching(/ENV_NAMES.*N8N_RUNNERS_LEVEL/)]);
    });

    test("a variable in a comment of the compose file is not read by it", () => {
      const compose = swap(CLEAN_COMPOSE, "services:\n", "# the value of ${SOMETHING_ELSE} is not read here\nservices:\n");
      expect(check({ compose })).toEqual([]);
    });

    test("no ENV_NAMES line at all", () => {
      expect(check({ provision: swap(CLEAN_PROVISION, `${LINE}\n`, "") })).toEqual([expect.stringMatching(/ENV_NAMES/)]);
    });

    test("the line in a comment does not count", () => {
      const provision = swap(CLEAN_PROVISION, `${LINE}\n`, `# ${LINE}\n`);
      expect(check({ provision })).toEqual([expect.stringMatching(/ENV_NAMES/)]);
    });

    test("names only, never a value", () => {
      const provision = swap(CLEAN_PROVISION, LINE, 'ENV_NAMES="POSTGRES_PASSWORD"');
      const problems = check({ provision });
      expect(problems).toHaveLength(1);
      expect(problems[0]).toMatch(/N8N_ENCRYPTION_KEY/);
    });

    test("with no compose file there is nothing to compare, and no extra line", () => {
      expect(check({ compose: null })).toEqual([expect.stringContaining("docker-compose.yml: ")]);
    });
  });

  describe("provision.sh", () => {
    test.each(["set -x", "set -ex", "set -euxo pipefail", "set -o xtrace", "bash -x /opt/lendloop/provision.sh"])(
      "%s would print secrets into the log",
      (line) => {
        const provision = `${CLEAN_PROVISION}${line}\n`;
        expect(check({ provision })).toEqual([expect.stringMatching(/xtrace|-x/)]);
      },
    );

    test("set +x and a comment about xtrace are fine", () => {
      const provision = `${CLEAN_PROVISION}# never use set -x here\nset +x\n`;
      expect(check({ provision })).toEqual([]);
    });

    test("over the size that fits in the instance's user data", () => {
      const provision = `${CLEAN_PROVISION}# ${"x".repeat(MAX_PROVISION_BYTES)}\n`;
      const problems = check({ provision });
      expect(problems).toEqual([expect.stringMatching(/provision\.sh.*bytes.*user data/)]);
      expect(problems[0]).toContain(String(MAX_PROVISION_BYTES));
    });

    test("exactly at the size limit is still fine", () => {
      const filler = MAX_PROVISION_BYTES - Buffer.byteLength(CLEAN_PROVISION) - 3;
      const provision = `${CLEAN_PROVISION}# ${"x".repeat(filler)}\n`;
      expect(Buffer.byteLength(provision)).toBe(MAX_PROVISION_BYTES);
      expect(check({ provision })).toEqual([]);
    });

    test("the limit is well under the 16 KB EC2 allows, because the stack adds its own lines in front", () => {
      expect(MAX_PROVISION_BYTES).toBeLessThanOrEqual(10 * 1024);
    });

    test("carriage returns do not count towards the size, because the bundle is built with plain line ends", () => {
      const lines = CLEAN_PROVISION.split("\n");
      const provision = lines.join("\r\n");
      expect(check({ provision })).toEqual([]);
    });

    describe("formatting a disk", () => {
      // The data volume holds the database, so a disk is formatted only when nothing says it holds data: blkid -p
      // finds no signature, wipefs lists none either (it knows more kinds, a partition table among them), and lsblk
      // shows nothing mounted from it or stacked on it. A first megabyte of zeros is not a proof: a new encrypted
      // volume is not zero-filled, so such a test refuses to format a blank one.
      const probe = 'blkid -p -o export "$DEV" || rc=$?\n';
      const wipe = 'sigs=$(wipefs --no-act "$DEV")\n';
      const look = 'kinds=$(lsblk -n -o TYPE "$DEV"); mounts=$(lsblk -n -o MOUNTPOINT "$DEV")\n';
      const format = 'mkfs.xfs -q "$DEV"\n';
      const unchecked = [expect.stringMatching(/probing it \(blkid -p\)/)];
      const forced = [expect.stringMatching(/with -f/)];
      const erasing = [expect.stringMatching(/could erase/)];

      test("with none of the checks", () => {
        expect(check({ provision: CLEAN_PROVISION + format })).toEqual(unchecked);
      });

      test.each([
        ["the probe only", probe],
        ["the probe and the listing, but not lsblk", probe + wipe],
        ["the probe and lsblk, but not the listing", probe + look],
        ["the listing and lsblk, but not the probe", wipe + look],
        ["the old check of the first megabyte instead of the listing and lsblk", `${probe}cmp -s -n 1048576 "$DEV" /dev/zero || exit 1\n`],
      ])("with %s", (_, checks) => {
        expect(check({ provision: CLEAN_PROVISION + checks + format })).toEqual(unchecked);
      });

      test("with the checks after the format, which is too late", () => {
        expect(check({ provision: CLEAN_PROVISION + format + probe + wipe + look })).toEqual(unchecked);
      });

      test("with the listing before the probe", () => {
        expect(check({ provision: CLEAN_PROVISION + wipe + probe + look + format })).toEqual(unchecked);
      });

      test("after the probe, the listing and lsblk it is fine, and lsblk may come before the listing", () => {
        expect(check({ provision: CLEAN_PROVISION + probe + wipe + look + format })).toEqual([]);
        expect(check({ provision: CLEAN_PROVISION + probe + look + wipe + format })).toEqual([]);
      });

      test("a comment that mentions mkfs is not a format", () => {
        expect(check({ provision: `${CLEAN_PROVISION}# never run mkfs here\n` })).toEqual([]);
      });

      test("a comment that names a check does not count as the check", () => {
        const provision = `${CLEAN_PROVISION}${probe}# wipefs --no-act, lsblk\n${format}`;
        expect(check({ provision })).toEqual(unchecked);
      });

      test("nor does a comment at the end of a line", () => {
        const provision = `${CLEAN_PROVISION}blkid -p "$DEV" || rc=$? # wipefs --no-act and lsblk follow\n${format}`;
        expect(check({ provision })).toEqual(unchecked);
      });

      describe("mkfs is run without -f, so that it refuses a filesystem that it can see", () => {
        const checked = CLEAN_PROVISION + probe + wipe + look;

        test.each([
          'mkfs.xfs -f "$DEV"',
          'mkfs.xfs -q -f "$DEV"',
          'mkfs.xfs -qf "$DEV"',
          'mkfs.xfs -fq "$DEV"',
          'mkfs.xfs -C "$DEV"',
          'mkfs.xfs -qC "$DEV"',
          'mkfs.ext4 -F "$DEV"',
          'mkfs -t xfs -f "$DEV"',
        ])("%s", (line) => {
          expect(check({ provision: `${checked}${line}\n` })).toEqual(forced);
        });

        test.each(['mkfs.xfs -q "$DEV"', 'mkfs.xfs "$DEV"', 'mkfs.xfs -q -L data "$DEV"', 'mkfs.xfs -m crc=1 "$DEV"'])("%s is fine", (line) => {
          expect(check({ provision: `${checked}${line}\n` })).toEqual([]);
        });

        test("a comment that says -f does not count", () => {
          expect(check({ provision: `${checked}# not mkfs.xfs -f\n${format}` })).toEqual([]);
          expect(check({ provision: `${checked}mkfs.xfs -q "$DEV" # never -f\n` })).toEqual([]);
        });
      });

      describe("wipefs only lists", () => {
        const before = CLEAN_PROVISION + probe;
        const after = look + format;

        test.each([
          'sigs=$(wipefs "$DEV")',
          'wipefs -a "$DEV"',
          'wipefs --all "$DEV"',
          'wipefs -af "$DEV"',
          'wipefs --no-act --all "$DEV"',
          'wipefs --force --no-act "$DEV"',
          'wipefs -o 0x0 "$DEV"',
          'wipefs --offset 0 "$DEV"',
        ])("%s", (line) => {
          expect(check({ provision: `${before}${line}\n${after}` })).toEqual(erasing);
        });

        test.each(['sigs=$(wipefs --no-act "$DEV")', 'sigs=$(wipefs -n "$DEV")'])("%s is fine", (line) => {
          expect(check({ provision: `${before}${line}\n${after}` })).toEqual([]);
        });

        test("a comment that says wipefs -a does not count", () => {
          expect(check({ provision: `${before}${wipe}# never wipefs -a here\n${after}` })).toEqual([]);
          expect(check({ provision: `${before}sigs=$(wipefs --no-act "$DEV") # never -a\n${after}` })).toEqual([]);
        });
      });
    });

    test("reading the parameters from the path without its trailing slash", () => {
      const provision = swap(CLEAN_PROVISION, "/lendloop/n8n/}", "/lendloop/n8n}");
      expect(check({ provision })).toEqual([expect.stringMatching(/trailing slash/)]);
    });

    test("a literal --path with no trailing slash", () => {
      const provision = swap(CLEAN_PROVISION, '--path "$PARAMETER_PATH"', "--path /lendloop/n8n");
      expect(check({ provision }).join("\n")).toMatch(/trailing slash/);
    });

    test("a literal --path with its trailing slash is fine", () => {
      const provision = swap(CLEAN_PROVISION, '--path "$PARAMETER_PATH"', "--path /lendloop/n8n/");
      expect(check({ provision })).toEqual([]);
    });

    test("a script that does not read the parameters by path at all", () => {
      const provision = swap(CLEAN_PROVISION, "get-parameters-by-path", "get-parameter");
      expect(check({ provision }).join("\n")).toMatch(/get-parameters-by-path/);
    });

    test("without strict mode", () => {
      const provision = swap(CLEAN_PROVISION, "set -Eeuo pipefail\n", "");
      expect(check({ provision })).toEqual([expect.stringMatching(/strict mode|set -/)]);
    });
  });

  describe("files that are not there", () => {
    test.each([["docker-compose.yml", { compose: null }], ["Caddyfile", { caddyfile: null }], ["provision.sh", { provision: null }]])(
      "%s",
      (name, files) => {
        expect(check(files)).toEqual([expect.stringContaining(`${name}: `)]);
        expect(check(files)[0]).toMatch(/missing|not there|no such/i);
      },
    );

    test("a folder that is not there", () => {
      expect(checkDeploy(path.join(dir, "no-such-folder"), { referenceCompose: reference })).toEqual([
        expect.stringMatching(/docker-compose\.yml: .*(missing|not there)/i),
        expect.stringMatching(/Caddyfile: .*(missing|not there)/i),
        expect.stringMatching(/provision\.sh: .*(missing|not there)/i),
      ]);
    });

    test("a reference compose file that is not there says so and does not guess", () => {
      expect(checkDeploy(deployFolder({}), { referenceCompose: path.join(dir, "gone.yml") })).toEqual([
        expect.stringMatching(/reference.*(missing|not there)/i),
      ]);
    });
  });

  test("several broken rules give several lines, one each", () => {
    const compose = swap(swap(CLEAN_COMPOSE, "n8nio/n8n:3.5.5", "n8nio/n8n:3.5.4"), 'N8N_SECURE_COOKIE: "true"', 'N8N_SECURE_COOKIE: "false"');
    const caddyfile = swap(CLEAN_CADDYFILE, "\trespond @webhook_test 404\n", "");
    const problems = check({ compose, caddyfile });
    expect(problems).toHaveLength(3);
  });

  test("comments in the compose file are not read as settings", () => {
    const compose = swap(CLEAN_COMPOSE, "services:\n", "# env_file would be wrong; N8N_SECURE_COOKIE: false would be wrong\nservices:\n");
    expect(check({ compose })).toEqual([]);
  });
});

describe("the command", () => {
  const run = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8" });

  // The real deploy files with one change, in a folder of their own: the command compares the tags with the
  // real n8n/docker-compose.yml, so only the real files can be the starting point here.
  function realFolderWith(change) {
    const folder = path.join(dir, "real-copy");
    mkdirSync(folder);
    for (const name of ["docker-compose.yml", "Caddyfile", "provision.sh"]) {
      const text = readFileSync(path.join(REAL_DEPLOY, name), "utf8");
      writeFileSync(path.join(folder, name), name === "docker-compose.yml" ? change(text) : text);
    }
    return folder;
  }

  test("the real folder: exit 0 and a summary", () => {
    const result = run(REAL_DEPLOY);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/3 files checked/);
  });

  test("with no argument it checks the deploy folder of the repo", () => {
    const result = run();
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/3 files checked/);
  });

  test("a broken folder: exit 1, one line to a problem, then a summary", () => {
    const folder = realFolderWith((text) => swap(text, 'N8N_SECURE_COOKIE: "true"', 'N8N_SECURE_COOKIE: "false"'));
    const result = run(folder);
    expect(result.status).toBe(1);
    const lines = result.stderr.trim().split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/N8N_SECURE_COOKIE/);
    expect(lines[1]).toMatch(/3 files checked, 1 problem$/);
  });

  test("never prints the text of a value, only where the problem is", () => {
    // A made-up value, low in entropy and put together here so that no scanner takes the line for a real one.
    const fake = "ab".repeat(16);
    const folder = realFolderWith((text) =>
      swap(text, 'N8N_SECURE_COOKIE: "true"', `N8N_SECURE_COOKIE: "true"\n      LENDLOOP_TO_N8N_SECRET: "${fake}"`),
    );
    const result = run(folder);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("LENDLOOP_TO_N8N_SECRET");
    expect(result.stderr).not.toContain(fake);
  });
});
