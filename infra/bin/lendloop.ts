#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { App } from "aws-cdk-lib";
import { N8nHostStack } from "../lib/n8n-host-stack";

// Settings come from the environment, never from a file in the repo:
//   CDK_DEFAULT_ACCOUNT  set by the CDK from the AWS profile; the stack deploys to that account only
//   ALARM_EMAIL          receives the instance alarm mails (confirm the subscription by hand)
//   BUDGET_EMAIL         receives the budget mails; defaults to ALARM_EMAIL
//   SETUP_CIDR           optional, for example 203.0.113.7/32: setup mode, port 443 only for that address
//   BUNDLE_PATH          the server bundle directory; defaults to dist/server-bundle at the repo root
function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

const account = required("CDK_DEFAULT_ACCOUNT");
const alarmEmail = required("ALARM_EMAIL");
const pin = JSON.parse(readFileSync(join(__dirname, "..", "ami.json"), "utf8")) as {
  region: string;
  amiId: string;
};

const app = new App();
new N8nHostStack(app, "LendloopN8nHost", {
  env: { account, region: pin.region },
  amiId: pin.amiId,
  setupCidr: process.env.SETUP_CIDR || undefined,
  alarmEmail,
  budgetEmail: process.env.BUDGET_EMAIL || alarmEmail,
  bundlePath: resolve(process.env.BUNDLE_PATH || join(__dirname, "..", "..", "dist", "server-bundle")),
  description: "LendLoop: n8n on one small instance",
});
