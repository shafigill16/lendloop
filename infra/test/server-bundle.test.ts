import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { App } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { N8nHostStack } from "../lib/n8n-host-stack";

// The stack with the REAL server bundle: what scripts/build-server-bundle.mjs makes from deploy/ and
// n8n/workflows, not the stub that the other tests use. It pins what only the two together can show: that
// the user data fits in what EC2 allows, and that what is uploaded is the bundle and nothing else.

const REPO_ROOT = join(__dirname, "..", "..");
const DUMMY_ACCOUNT = "111111111111";

// EC2 refuses user data over 16 KB (16384 bytes, before the base64 encoding).
const EC2_USER_DATA_LIMIT = 16 * 1024;
// A token in the template (the address of the bundle, the id of the data volume) is a few dozen bytes once it is
// filled in at deploy. This is more than any of them can be.
const TOKEN_ALLOWANCE = 150;
// What the stack keeps free for itself to grow into: the real script and the stack's own lines must fit
// in the limit with this much to spare.
const HEADROOM = 2 * 1024;

function filesUnder(folder: string, prefix = ""): string[] {
  return readdirSync(folder, { withFileTypes: true })
    .flatMap((entry) =>
      entry.isDirectory() ? filesUnder(join(folder, entry.name), `${prefix}${entry.name}/`) : [`${prefix}${entry.name}`],
    )
    .sort();
}

describe("the stack with the real server bundle", () => {
  let work: string;
  let bundle: string;
  let outdir: string;
  let template: Template;

  beforeAll(() => {
    work = mkdtempSync(join(tmpdir(), "lendloop-real-bundle-"));
    bundle = join(work, "bundle");
    outdir = join(work, "cdk.out");
    execFileSync(process.execPath, [join(REPO_ROOT, "scripts", "build-server-bundle.mjs"), "--out", bundle], {
      stdio: ["ignore", "ignore", "inherit"],
    });
    const app = new App({ outdir });
    const stack = new N8nHostStack(app, "RealBundleStack", {
      env: { account: DUMMY_ACCOUNT, region: "us-east-1" },
      amiId: "ami-0123456789abcdef0",
      alarmEmail: "alarms@example.com",
      budgetEmail: "budgets@example.com",
      bundlePath: bundle,
    });
    template = Template.fromStack(stack);
  });

  afterAll(() => {
    rmSync(work, { recursive: true, force: true });
  });

  function userDataParts(): unknown[] {
    const [instance] = Object.values(template.findResources("AWS::EC2::Instance"));
    return instance.Properties.UserData["Fn::Base64"]["Fn::Join"][1] as unknown[];
  }

  it("keeps the user data well inside the 16 KB that EC2 allows", () => {
    const parts = userDataParts();
    const text = parts.filter((part): part is string => typeof part === "string");
    const tokens = parts.length - text.length;
    const bytes = text.reduce((sum, part) => sum + Buffer.byteLength(part), 0) + tokens * TOKEN_ALLOWANCE;
    expect(bytes).toBeLessThanOrEqual(EC2_USER_DATA_LIMIT - HEADROOM);
  });

  it("holds the whole of the bundle's provision.sh, with the shebang taken off", () => {
    const joined = userDataParts()
      .map((part) => (typeof part === "string" ? part : "<token>"))
      .join("");
    const script = readFileSync(join(bundle, "provision.sh"), "utf8").replace(/^#![^\n]*\n/, "");
    expect(joined).toContain(script);
    expect(joined.startsWith("#!/bin/bash\n")).toBe(true);
    expect(joined.split("#!/bin/bash").length - 1).toBe(1);
  });

  it("uploads the bundle and nothing else: the staged asset holds exactly its files", () => {
    const staged = readdirSync(outdir).filter((name) => name.startsWith("asset."));
    expect(staged).toHaveLength(1);
    expect(filesUnder(join(outdir, staged[0]))).toEqual(filesUnder(bundle));
    expect(filesUnder(bundle)).toEqual([
      "Caddyfile",
      "docker-compose.yml",
      "provision.sh",
      "workflows/error-reporter.json",
      "workflows/loan-notification.json",
      "workflows/overdue-reminders.json",
    ]);
  });
});
