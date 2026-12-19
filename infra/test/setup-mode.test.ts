import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { App } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { describe, expect, it } from "vitest";
import { N8nHostStack, setupCidrFromEnv } from "../lib/n8n-host-stack";

// Setup mode is the only guard on the first visit to a fresh n8n, so it must never be on or off by
// accident: an unset or empty SETUP_CIDR is an error, and "open" is the one way to ask for the world.
const CIDR = "203.0.113.7/32";

function ingressOn443(setupCidr: string | undefined): string[] {
  const dir = mkdtempSync(join(tmpdir(), "lendloop-bundle-"));
  writeFileSync(join(dir, "provision.sh"), "#!/bin/bash\necho stub provision\n");
  const stack = new N8nHostStack(new App(), "Setup", {
    env: { account: "111111111111", region: "us-east-1" },
    amiId: "ami-0123456789abcdef0",
    setupCidr,
    alarmEmail: "alarms@example.com",
    budgetEmail: "budgets@example.com",
    bundlePath: dir,
  });
  const template = Template.fromStack(stack);
  const rules = [
    ...Object.values(template.findResources("AWS::EC2::SecurityGroup")).flatMap(
      (g) => (g.Properties.SecurityGroupIngress ?? []) as Record<string, unknown>[],
    ),
    ...Object.values(template.findResources("AWS::EC2::SecurityGroupIngress")).map((r) => r.Properties as Record<string, unknown>),
  ];
  return rules.filter((r) => r.FromPort === 443).map((r) => r.CidrIp as string);
}

describe("setupCidrFromEnv", () => {
  it("refuses to go on when SETUP_CIDR is not set, and names both choices", () => {
    expect(() => setupCidrFromEnv(undefined)).toThrow(/SETUP_CIDR is not set/);
    expect(() => setupCidrFromEnv(undefined)).toThrow(/open/);
    expect(() => setupCidrFromEnv(undefined)).toThrow(/address/i);
  });

  it("refuses an empty value the same way", () => {
    expect(() => setupCidrFromEnv("")).toThrow(/SETUP_CIDR is not set/);
    expect(() => setupCidrFromEnv("")).toThrow(/open/);
  });

  it.each(["my house", "203.0.113.7", "0.0.0.0/0", "203.0.113.7/3", "Open", "OPEN", " open", "open "])(
    "refuses %j, which is neither a valid block nor the word open",
    (value) => {
      expect(() => setupCidrFromEnv(value)).toThrow(/SETUP_CIDR/);
      expect(() => setupCidrFromEnv(value)).toThrow(/open/);
    },
  );

  it("turns the word open into no limit", () => {
    expect(setupCidrFromEnv("open")).toBeUndefined();
  });

  it("passes a valid block through unchanged", () => {
    expect(setupCidrFromEnv(CIDR)).toBe(CIDR);
    expect(setupCidrFromEnv("203.0.113.0/24")).toBe("203.0.113.0/24");
  });
});

describe("the stack, given what SETUP_CIDR means", () => {
  it("opens 443 to the world for open", () => {
    expect(ingressOn443(setupCidrFromEnv("open"))).toEqual(["0.0.0.0/0"]);
  });

  it("opens 443 only to the address for a valid block", () => {
    expect(ingressOn443(setupCidrFromEnv(CIDR))).toEqual([CIDR]);
  });
});
