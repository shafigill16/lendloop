import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { App, CfnResource, TagManager } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { beforeAll, describe, expect, it } from "vitest";
import { N8nHostStack } from "../lib/n8n-host-stack";

// A made-up account: the real one comes from the environment at deploy and is never in a file.
const DUMMY_ACCOUNT = "111111111111";
const DUMMY_AMI = "ami-0123456789abcdef0";
const SETUP_CIDR = "203.0.113.7/32";
const ALARM_EMAIL = "alarms@example.com";
const BUDGET_EMAIL = "budgets@example.com";

function makeBundle(): string {
  const dir = mkdtempSync(join(tmpdir(), "lendloop-bundle-"));
  writeFileSync(join(dir, "provision.sh"), "#!/bin/bash\necho stub provision\n");
  mkdirSync(join(dir, "caddy"));
  writeFileSync(join(dir, "caddy", "Caddyfile"), "# stub\n");
  return dir;
}

function build(setupCidr?: string) {
  const app = new App();
  const stack = new N8nHostStack(app, "TestStack", {
    env: { account: DUMMY_ACCOUNT, region: "us-east-1" },
    amiId: DUMMY_AMI,
    setupCidr,
    alarmEmail: ALARM_EMAIL,
    budgetEmail: BUDGET_EMAIL,
    bundlePath: makeBundle(),
  });
  return { stack, template: Template.fromStack(stack) };
}

type Rule = { port: number; cidr: string };

// Every inbound rule of every security group in the template, inline or separate.
function inboundRules(template: Template): Rule[] {
  const rules: Rule[] = [];
  const add = (r: Record<string, unknown>) => {
    expect(r.IpProtocol).toBe("tcp");
    expect(r.FromPort).toBe(r.ToPort);
    expect(r.CidrIpv6).toBeUndefined();
    expect(r.SourceSecurityGroupId).toBeUndefined();
    rules.push({ port: r.FromPort as number, cidr: r.CidrIp as string });
  };
  for (const sg of Object.values(template.findResources("AWS::EC2::SecurityGroup"))) {
    for (const r of (sg.Properties.SecurityGroupIngress ?? []) as Record<string, unknown>[]) add(r);
  }
  for (const r of Object.values(template.findResources("AWS::EC2::SecurityGroupIngress"))) {
    add(r.Properties);
  }
  return rules;
}

function sorted(rules: Rule[]): Rule[] {
  return [...rules].sort((a, b) => a.port - b.port || a.cidr.localeCompare(b.cidr));
}

describe("N8nHostStack, default mode", () => {
  let stack: N8nHostStack;
  let template: Template;
  beforeAll(() => {
    ({ stack, template } = build());
  });

  it("has exactly one instance: t4g.small, IMDSv2 required, standard credits, no key pair", () => {
    template.resourceCountIs("AWS::EC2::Instance", 1);
    template.hasResourceProperties("AWS::EC2::Instance", {
      InstanceType: "t4g.small",
      ImageId: DUMMY_AMI,
      CreditSpecification: { CPUCredits: "standard" },
    });
    const [inst] = Object.values(template.findResources("AWS::EC2::Instance"));
    expect(inst.Properties.KeyName).toBeUndefined();
    // IMDSv2 is enforced on the instance itself or through a launch template it uses.
    const launchTemplates = Object.values(template.findResources("AWS::EC2::LaunchTemplate"));
    const imds = [
      inst.Properties.MetadataOptions,
      ...launchTemplates.map((l) => l.Properties.LaunchTemplateData?.MetadataOptions),
    ].filter(Boolean);
    expect(imds.length).toBeGreaterThan(0);
    for (const m of imds) expect(m.HttpTokens).toBe("required");
    template.resourceCountIs("AWS::EC2::KeyPair", 0);
  });

  it("has one encrypted 20 GB gp3 root volume that goes with the instance", () => {
    template.hasResourceProperties("AWS::EC2::Instance", {
      BlockDeviceMappings: [
        {
          DeviceName: "/dev/xvda",
          Ebs: { VolumeSize: 20, VolumeType: "gp3", Encrypted: true, DeleteOnTermination: true },
        },
      ],
    });
  });

  it("replaces the instance when the user data changes, on purpose", () => {
    const [inst] = Object.entries(template.findResources("AWS::EC2::Instance"));
    // The logical id ends with a hash of the user data only when replacement is on.
    expect(inst[0]).toMatch(/^N8nInstance[0-9A-F]{8}[0-9a-f]{16}$/);
  });

  it("puts the instance in one public subnet, with no NAT and no endpoints", () => {
    template.resourceCountIs("AWS::EC2::VPC", 1);
    template.resourceCountIs("AWS::EC2::Subnet", 1);
    template.resourceCountIs("AWS::EC2::NatGateway", 0);
    template.resourceCountIs("AWS::EC2::VPCEndpoint", 0);
    template.resourceCountIs("AWS::EC2::InternetGateway", 1);
  });

  it("gives the instance an Elastic IP and exports it, the instance id and the data volume id", () => {
    template.resourceCountIs("AWS::EC2::EIP", 1);
    template.resourceCountIs("AWS::EC2::EIPAssociation", 1);
    const outputs = template.toJSON().Outputs as Record<string, unknown>;
    expect(Object.keys(outputs).sort()).toEqual(["DataVolumeId", "ElasticIp", "InstanceId"]);
  });

  it("opens only 80 and 443 to the world, and never 22", () => {
    const rules = inboundRules(template);
    expect(sorted(rules)).toEqual([
      { port: 80, cidr: "0.0.0.0/0" },
      { port: 443, cidr: "0.0.0.0/0" },
    ]);
    expect(rules.some((r) => r.port === 22)).toBe(false);
  });

  // Every statement of the inline policies of the instance role that names an ssm action.
  function ssmStatements(template: Template) {
    const found: { Effect: string; Action: string | string[]; Resource?: unknown; NotResource?: unknown }[] = [];
    for (const p of Object.values(template.findResources("AWS::IAM::Policy"))) {
      for (const s of p.Properties.PolicyDocument.Statement) {
        const actions: string[] = [s.Action].flat();
        if (actions.some((a) => a.startsWith("ssm:"))) found.push(s);
      }
    }
    return found;
  }

  it("allows the parameter access to /lendloop/n8n/* only", () => {
    const allows = ssmStatements(template).filter((s) => s.Effect === "Allow");
    expect(allows).toHaveLength(1);
    expect([allows[0].Action].flat().sort()).toEqual([
      "ssm:GetParameter",
      "ssm:GetParameters",
      "ssm:GetParametersByPath",
    ]);
    const resource = JSON.stringify(allows[0].Resource);
    expect(resource).toContain(":parameter/lendloop/n8n/*");
    expect(resource).not.toContain("parameter/*");
    // The Session Manager managed policy is on the instance role.
    const roles = Object.values(template.findResources("AWS::IAM::Role"));
    const withSsm = roles.filter((r) =>
      JSON.stringify(r.Properties.ManagedPolicyArns ?? []).includes("AmazonSSMManagedInstanceCore"),
    );
    expect(withSsm).toHaveLength(1);
  });

  // That managed policy allows ssm:GetParameter(s) on every parameter in the account, and IAM adds allows
  // together, so the allow above narrows nothing. The explicit deny does.
  it("denies reading every parameter outside /lendloop/n8n/*, so the managed policy cannot widen the allow", () => {
    const denies = ssmStatements(template).filter((s) => s.Effect === "Deny");
    expect(denies).toHaveLength(1);
    expect([denies[0].Action].flat().sort()).toEqual([
      "ssm:GetParameter",
      "ssm:GetParameterHistory",
      "ssm:GetParameters",
      "ssm:GetParametersByPath",
    ]);
    // The same pattern the allow names, as the one thing that is not denied.
    const allowed = ssmStatements(template).find((s) => s.Effect === "Allow");
    expect(denies[0].Resource).toBeUndefined();
    expect(denies[0].NotResource).toEqual(allowed?.Resource);
    const notResource = JSON.stringify(denies[0].NotResource);
    expect(notResource).toContain(":parameter/lendloop/n8n/*");
    expect(notResource).not.toContain("parameter/*");
    // One pattern only; the path as the provision script asks for it ("/lendloop/n8n/") matches it.
    expect([denies[0].NotResource].flat()).toHaveLength(1);
  });

  // The Linux image launches with a hop limit of 2 so that containers can reach the metadata service. The
  // n8n containers are one bridge hop away: with 1 they cannot fetch the instance role's credentials.
  it("lets only the host itself reach the metadata service: hop limit 1, tokens required", () => {
    const [inst] = Object.values(template.findResources("AWS::EC2::Instance"));
    const launchTemplates = Object.values(template.findResources("AWS::EC2::LaunchTemplate"));
    const options = [
      inst.Properties.MetadataOptions,
      ...launchTemplates.map((l) => l.Properties.LaunchTemplateData?.MetadataOptions),
    ].filter(Boolean);
    expect(options.length).toBeGreaterThan(0);
    for (const m of options) {
      expect(m.HttpTokens).toBe("required");
      expect(m.HttpPutResponseHopLimit).toBe(1);
    }
  });

  it("lets the instance role read the bundle asset", () => {
    const policies = JSON.stringify(template.findResources("AWS::IAM::Policy"));
    expect(policies).toContain('"s3:GetObject"');
    expect(policies).not.toContain("s3:List");
    expect(policies).not.toContain("s3:PutObject");
    // The resource is the one bundle object: bucket and key, no wildcard.
    const asset = stack.node.findChild("ServerBundle") as unknown as { assetHash: string };
    const s3 = Object.values(template.findResources("AWS::IAM::Policy"))
      .flatMap((p) => p.Properties.PolicyDocument.Statement as { Action: unknown; Resource: unknown }[])
      .filter((s) => [s.Action].flat().includes("s3:GetObject"));
    expect(s3).toHaveLength(1);
    const parts = (s3[0].Resource as { "Fn::Join": [string, unknown[]] })["Fn::Join"][1];
    expect(parts[parts.length - 1]).toBe(`/${asset.assetHash}.zip`);
    expect(JSON.stringify(s3[0].Resource)).not.toContain("*");
  });

  it("keeps seven daily snapshots of the volumes tagged Backup=daily, not of the root volume", () => {
    template.resourceCountIs("AWS::DLM::LifecyclePolicy", 1);
    template.hasResourceProperties("AWS::DLM::LifecyclePolicy", {
      State: "ENABLED",
      PolicyDetails: {
        ResourceTypes: ["VOLUME"],
        TargetTags: [{ Key: "Backup", Value: "daily" }],
        Schedules: [
          {
            CreateRule: { Interval: 24, IntervalUnit: "HOURS" },
            RetainRule: { Count: 7 },
            CopyTags: true,
          },
        ],
      },
    });
    // The root volume is disposable: nothing marks it for backup.
    const [inst] = Object.values(template.findResources("AWS::EC2::Instance"));
    expect(JSON.stringify(inst)).not.toContain("daily");
    expect(JSON.stringify(inst.Properties.Tags)).not.toContain("Backup");
  });

  it("alarms by email when the status check fails for two minutes", () => {
    template.resourceCountIs("AWS::SNS::Topic", 1);
    template.hasResourceProperties("AWS::SNS::Subscription", {
      Protocol: "email",
      Endpoint: ALARM_EMAIL,
    });
    template.resourceCountIs("AWS::CloudWatch::Alarm", 1);
    template.hasResourceProperties("AWS::CloudWatch::Alarm", {
      Namespace: "AWS/EC2",
      MetricName: "StatusCheckFailed",
      Statistic: "Maximum",
      Period: 60,
      EvaluationPeriods: 2,
      DatapointsToAlarm: 2,
      Threshold: 1,
      ComparisonOperator: "GreaterThanOrEqualToThreshold",
      TreatMissingData: "notBreaching",
      AlarmActions: [{ Ref: Object.keys(template.findResources("AWS::SNS::Topic"))[0] }],
    });
  });

  it("has two monthly cost budgets, at 10 and 20 USD, on the Project=lendloop tag", () => {
    const budgets = Object.values(template.findResources("AWS::Budgets::Budget"));
    expect(budgets).toHaveLength(2);
    const amounts = budgets.map((b) => b.Properties.Budget.BudgetLimit.Amount).sort((a, b) => a - b);
    expect(amounts).toEqual([10, 20]);
    for (const b of budgets) {
      const data = b.Properties.Budget;
      expect(data.BudgetType).toBe("COST");
      expect(data.TimeUnit).toBe("MONTHLY");
      expect(data.BudgetLimit.Unit).toBe("USD");
      expect(data.FilterExpression.Tags.Key).toBe("user:Project");
      expect(data.FilterExpression.Tags.Values).toEqual(["lendloop"]);
      const subs = b.Properties.NotificationsWithSubscribers as {
        Notification: { NotificationType: string; ComparisonOperator: string; Threshold: number };
        Subscribers: { SubscriptionType: string; Address: string }[];
      }[];
      expect(subs.some((s) => s.Notification.NotificationType === "ACTUAL")).toBe(true);
      for (const s of subs) {
        expect(s.Notification.ComparisonOperator).toBe("GREATER_THAN");
        expect(s.Notification.Threshold).toBe(100);
        expect(s.Subscribers).toEqual([{ SubscriptionType: "EMAIL", Address: BUDGET_EMAIL }]);
      }
    }
  });

  it("puts Project=lendloop on every taggable resource", () => {
    const resources = template.toJSON().Resources as Record<
      string,
      { Type: string; Properties?: Record<string, unknown> }
    >;
    const taggable = stack.node
      .findAll()
      .filter(
        (c): c is CfnResource =>
          c instanceof CfnResource &&
          (TagManager.isTaggable(c) || "cdkTagManager" in (c as unknown as object)),
      );
    // Guard against a vacuous pass: the VPC, subnet, gateway, route table, group, instance, address,
    // role, topic, alarm, policy and budgets are all taggable.
    expect(taggable.length).toBeGreaterThanOrEqual(10);
    for (const c of taggable) {
      const res = resources[stack.resolve(c.logicalId) as string];
      const props = (res?.Properties ?? {}) as Record<string, { Key: string; Value: unknown }[]>;
      const tags = props.Tags ?? props.ResourceTags ?? [];
      expect(
        tags.some((t) => t.Key === "Project" && t.Value === "lendloop"),
        `${res?.Type} has no Project=lendloop tag`,
      ).toBe(true);
    }
  });

  it("needs no context lookup, so synth never calls AWS", () => {
    const assembly = App.of(stack)!.synth();
    expect(assembly.manifest.missing ?? []).toEqual([]);
  });

  it("holds no account id anywhere in the template", () => {
    expect(JSON.stringify(template.toJSON())).not.toContain(DUMMY_ACCOUNT);
  });

  it("runs the bundle's provision.sh from the user data, with the asset location", () => {
    const [inst] = Object.values(template.findResources("AWS::EC2::Instance"));
    const userData = JSON.stringify(inst.Properties.UserData);
    expect(userData).toContain("echo stub provision");
    expect(userData).toContain("BUNDLE_S3_URI");
    expect(userData).toContain("s3://");
    expect(userData).toContain("PARAMETER_PATH='/lendloop/n8n/'");
    // The script's own interpreter line is not repeated in the middle of the file.
    expect(userData.match(/#!\/bin\/bash/g)).toHaveLength(1);
  });
});

describe("N8nHostStack, data volume", () => {
  let stack: N8nHostStack;
  let template: Template;
  beforeAll(() => {
    ({ stack, template } = build());
  });

  const dataVolume = () => {
    const found = Object.entries(template.findResources("AWS::EC2::Volume"));
    expect(found).toHaveLength(1);
    return found[0];
  };

  it("is one encrypted gp3 volume of 10 GiB that is deleted with the stack", () => {
    const [, vol] = dataVolume();
    expect(vol.Properties).toMatchObject({ Size: 10, VolumeType: "gp3", Encrypted: true });
    expect(vol.DeletionPolicy).toBe("Delete");
    expect(vol.UpdateReplacePolicy).toBe("Delete");
  });

  it("sits in the subnet's zone, without reading the instance", () => {
    const [, vol] = dataVolume();
    const subnet = Object.values(template.findResources("AWS::EC2::Subnet"))[0];
    expect(vol.Properties.AvailabilityZone).toEqual(subnet.Properties.AvailabilityZone);
  });

  it("carries Project=lendloop and Backup=daily", () => {
    const [, vol] = dataVolume();
    const tags = vol.Properties.Tags as { Key: string; Value: string }[];
    expect(tags).toContainEqual({ Key: "Project", Value: "lendloop" });
    expect(tags).toContainEqual({ Key: "Backup", Value: "daily" });
  });

  it("does not depend on the bundle: no asset hash in its id or properties", () => {
    const [id, vol] = dataVolume();
    const asset = stack.node.findChild("ServerBundle") as unknown as { assetHash: string };
    expect(asset.assetHash).toMatch(/^[0-9a-f]{64}$/);
    expect(id).not.toContain(asset.assetHash.slice(0, 8));
    expect(JSON.stringify(vol)).not.toContain(asset.assetHash);
    expect(vol.DependsOn ?? []).toEqual([]);
  });

  it("is attached at /dev/sdf by the new instance itself, so a replaced instance can take it over", () => {
    // A CloudFormation volume attachment would fail on replacement (the volume is still attached to
    // the old instance while the new one is made), so the attach happens at boot with retries.
    template.resourceCountIs("AWS::EC2::VolumeAttachment", 0);
    const [inst] = Object.values(template.findResources("AWS::EC2::Instance"));
    const userData = JSON.stringify(inst.Properties.UserData);
    const [volumeId] = dataVolume();
    expect(userData).toContain("aws ec2 attach-volume");
    expect(userData).toContain("--device /dev/sdf");
    expect(userData).toContain("DATA_VOLUME_ID");
    expect(userData).toContain(volumeId);
    // The attach happens before the bundle's own script runs.
    expect(userData.indexOf("attach-volume")).toBeLessThan(userData.indexOf("echo stub provision"));
  });

  it("stops before the bundle script when the volume does not attach or its device does not appear", () => {
    const [inst] = Object.values(template.findResources("AWS::EC2::Instance"));
    const userData = inst.Properties.UserData["Fn::Base64"]["Fn::Join"][1]
      .map((p: unknown) => (typeof p === "string" ? p : "<token>"))
      .join("") as string;
    const bundleScript = userData.indexOf("echo stub provision");
    const noAttach = userData.indexOf("did not attach");
    const noDevice = userData.indexOf("device did not appear");
    expect(noAttach).toBeGreaterThan(-1);
    expect(noDevice).toBeGreaterThan(-1);
    expect(noAttach).toBeLessThan(noDevice);
    expect(noDevice).toBeLessThan(bundleScript);
    // Each message is followed by a failing exit, not just printed.
    expect(userData).toMatch(/did not attach" >&2; exit 1/);
    expect(userData).toMatch(/device did not appear: \$DEV" >&2; exit 1/);
    // The attach counts only in state "attached" (not "attaching"), and the device path is set once.
    expect(userData).toContain("State=='attached'");
    expect(userData.match(/DEV=/g)).toHaveLength(1);
    expect(userData).toContain('[ -e "$DEV" ]');
    // It also stays under set -e, so any other failing step stops the script too.
    expect(userData).toContain("set -euo pipefail");
  });

  it("lets the instance attach and look up only this volume", () => {
    const [volumeId] = dataVolume();
    const statements = Object.values(template.findResources("AWS::IAM::Policy")).flatMap(
      (p) => p.Properties.PolicyDocument.Statement as { Action: string | string[]; Resource: unknown; Condition?: unknown }[],
    );
    const attach = statements.filter((s) => [s.Action].flat().includes("ec2:AttachVolume"));
    expect(attach.length).toBeGreaterThan(0);
    const text = JSON.stringify(attach);
    expect(text).toContain(volumeId);
    // On instances, only ones tagged for this project.
    expect(text).toContain("ec2:ResourceTag/Project");
    expect(text).not.toContain("ec2:DetachVolume");
    const describe = statements.filter((s) => [s.Action].flat().includes("ec2:DescribeVolumes"));
    expect(describe).toHaveLength(1);
  });
});

describe("N8nHostStack, setup mode", () => {
  it("limits 443 to the setup address and keeps 80 open", () => {
    const { template } = build(SETUP_CIDR);
    const rules = inboundRules(template);
    expect(sorted(rules)).toEqual([
      { port: 80, cidr: "0.0.0.0/0" },
      { port: 443, cidr: SETUP_CIDR },
    ]);
    expect(rules.some((r) => r.port === 22)).toBe(false);
  });

  const withCidr = (setupCidr: string) => () =>
    new N8nHostStack(new App(), "Cidr", {
      env: { account: DUMMY_ACCOUNT, region: "us-east-1" },
      amiId: DUMMY_AMI,
      setupCidr,
      alarmEmail: ALARM_EMAIL,
      budgetEmail: BUDGET_EMAIL,
      bundlePath: makeBundle(),
    });

  it.each([
    "my house",
    "",
    "203.0.113.7",
    "203.0.113.7/3", // a dropped digit from /32: it would open about an eighth of the internet
    "203.0.113.7/0",
    "0.0.0.0/0",
    "10.0.0.0/8",
    "203.0.113.0/23",
    "999.1.1.1/32",
    "203.0.113.256/32",
    "203.0.113.7/33",
    "203.0.113.7/032",
    "01.2.3.4/32",
    "203.0.113.7/ 32",
    "203.0.113.7/32 ",
    "203.0.113.7/-1",
    "203.0.113/32",
    "203.0.113.7.1/32",
    "203.0.113.7/24", // host bits set
    "203.0.113.130/25", // host bits set
    "203.0.113.1/31", // host bit set
  ])("refuses the setup address %j", (cidr) => {
    expect(withCidr(cidr)).toThrow(/setupCidr/);
  });

  it.each(["203.0.113.7/32", "203.0.113.0/24", "203.0.113.128/25", "203.0.113.0/30", "10.1.2.3/32"])(
    "accepts the setup address %s",
    (cidr) => {
      const rules = inboundRules(build(cidr).template);
      expect(rules).toContainEqual({ port: 443, cidr });
    },
  );
});

describe("infra/ami.json", () => {
  it("pins one AMI id for us-east-1", () => {
    const pin = JSON.parse(readFileSync(join(__dirname, "..", "ami.json"), "utf8"));
    expect(pin.region).toBe("us-east-1");
    expect(pin.amiId).toMatch(/^ami-[0-9a-f]{8,17}$/);
  });
});
