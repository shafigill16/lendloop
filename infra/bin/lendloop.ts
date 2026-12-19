#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { App } from "aws-cdk-lib";
import { N8nHostStack, setupCidrFromEnv } from "../lib/n8n-host-stack";

// Settings come from the environment, never from a file in the repo:
//   CDK_DEFAULT_ACCOUNT  set by the CDK from the AWS profile; the stack deploys to that account only
//   ALARM_EMAIL          receives the instance alarm mails (confirm the subscription by hand)
//   BUDGET_EMAIL         receives the budget mails; defaults to ALARM_EMAIL
//   SETUP_CIDR           required, there is no default: an address block such as 203.0.113.7/32 (setup mode: port 443
//                        only for that address) or the word open (port 443 for everyone). Unset or empty stops the
//                        synth, so a forgotten variable can never open the setup window to the world by itself.
//   BUNDLE_PATH          the server bundle directory; defaults to dist/server-bundle at the repo root.
//                        It is built here, from deploy/ and n8n/workflows, before the stack is made.
function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

const account = required("CDK_DEFAULT_ACCOUNT");
const alarmEmail = required("ALARM_EMAIL");
// Checked first, before anything is built: an unset or unusable value stops here.
const setupCidr = setupCidrFromEnv(process.env.SETUP_CIDR);
const pin = JSON.parse(readFileSync(join(__dirname, "..", "ami.json"), "utf8")) as {
  region: string;
  amiId: string;
};

// The stack uploads what is in the bundle folder, and a changed bundle replaces the instance, so the folder is
// built again each time and never reused. The script refuses to build when the deploy files break a rule
// (scripts/check-deploy.mjs) and to clear a folder that holds anything but a bundle; its output is its list of
// files, which is not needed here, and its errors reach the screen.
const repoRoot = join(__dirname, "..", "..");
const bundlePath = resolve(process.env.BUNDLE_PATH || join(repoRoot, "dist", "server-bundle"));
execFileSync(process.execPath, [join(repoRoot, "scripts", "build-server-bundle.mjs"), "--out", bundlePath], {
  stdio: ["ignore", "ignore", "inherit"],
});

const app = new App();
new N8nHostStack(app, "LendloopN8nHost", {
  env: { account, region: pin.region },
  amiId: pin.amiId,
  setupCidr,
  alarmEmail,
  budgetEmail: process.env.BUDGET_EMAIL || alarmEmail,
  bundlePath,
  description: "LendLoop: n8n on one small instance",
});
