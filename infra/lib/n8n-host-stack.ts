import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  Aws,
  CfnOutput,
  Duration,
  RemovalPolicy,
  Size,
  Fn,
  Stack,
  StackProps,
  Tags,
  Token,
  aws_budgets as budgets,
  aws_cloudwatch as cloudwatch,
  aws_cloudwatch_actions as cloudwatchActions,
  aws_dlm as dlm,
  aws_ec2 as ec2,
  aws_iam as iam,
  aws_s3_assets as s3Assets,
  aws_sns as sns,
  aws_sns_subscriptions as subscriptions,
} from "aws-cdk-lib";
import { Construct } from "constructs";

export const PROJECT_TAG = { key: "Project", value: "lendloop" } as const;

/** The path under which the instance may read its settings and secrets (and nothing else). */
export const PARAMETER_PATH = "/lendloop/n8n";

export interface N8nHostStackProps extends StackProps {
  /**
   * The AMI id from infra/ami.json. A different id replaces the instance (the data volume, with the
   * database on it, is kept and taken over by the new instance).
   */
  amiId: string;
  /**
   * Setup mode: when set, port 443 is open only to this address (for example "203.0.113.7/32";
   * a single address, or a block of /24 to /32 with no host bits set) until the n8n owner account exists. When not set, port 443 is open to the world.
   */
  setupCidr?: string;
  /** Receives the alarm mails (the subscription must be confirmed by hand). */
  alarmEmail: string;
  /** Receives the budget mails. */
  budgetEmail: string;
  /** Directory of the server bundle: it holds provision.sh, which the instance runs on first boot. */
  bundlePath: string;
}

/**
 * Setup mode is the only guard on the first visit to a fresh n8n, so the address is checked strictly:
 * four octets of 0 to 255 (no leading zeros), a prefix from /24 to /32 (a single address or a small
 * block, never a dropped digit such as /3), and no host bits set (so 203.0.113.7/24 is refused: the
 * block is 203.0.113.0/24, which is probably not what was meant). 0.0.0.0/0 fails the prefix rule.
 * Returns the problem, or undefined when the address is fine.
 */
export function setupCidrProblem(cidr: string): string | undefined {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/.exec(cidr);
  if (!match) return "not an IPv4 address with a prefix";
  const parts = match.slice(1, 6);
  if (parts.some((p) => p !== String(Number(p)))) return "numbers must not have leading zeros";
  const [a, b, c, d] = parts.slice(0, 4).map(Number);
  const prefix = Number(parts[4]);
  if ([a, b, c, d].some((o) => o > 255)) return "an octet is above 255";
  if (prefix < 24 || prefix > 32) return "the prefix must be from /24 to /32";
  const address = ((a << 24) | (b << 16) | (c << 8) | d) >>> 0;
  const hostMask = prefix === 32 ? 0 : (2 ** (32 - prefix) - 1) >>> 0;
  if ((address & hostMask) !== 0) return "host bits are set (use the first address of the block)";
  return undefined;
}

/**
 * What the SETUP_CIDR environment variable means, so that setup mode never switches itself on or off by
 * accident: a valid address block turns setup mode on (443 only for that block); the word `open` turns it
 * off (443 for the world); anything else, an unset or empty value included, stops the synth. Returns the
 * block, or undefined for `open`.
 */
export function setupCidrFromEnv(value: string | undefined): string | undefined {
  const choices = "set SETUP_CIDR to your own address with a prefix, such as 203.0.113.7/32 (setup mode: port 443 only for that address), or to the word open (port 443 for everyone)";
  if (value === undefined || value === "") throw new Error(`SETUP_CIDR is not set: ${choices}`);
  if (value === "open") return undefined;
  const problem = setupCidrProblem(value);
  if (problem) throw new Error(`SETUP_CIDR is not usable (${problem}, got: ${value}): ${choices}`);
  return value;
}

const AMI_ID = /^ami-[0-9a-f]{8,17}$/;

export class N8nHostStack extends Stack {
  /**
   * One named zone instead of the default lookup. A lookup would call AWS at synth and write the
   * account id to cdk.context.json. Zone "a" of us-east-1 offers t4g instances.
   */
  override get availabilityZones(): string[] {
    return [`${this.region}a`];
  }

  constructor(scope: Construct, id: string, props: N8nHostStackProps) {
    super(scope, id, props);

    const { amiId, setupCidr, alarmEmail, budgetEmail } = props;
    if (!AMI_ID.test(amiId)) throw new Error(`amiId is not an AMI id: ${amiId}`);
    if (setupCidr !== undefined) {
      const problem = setupCidrProblem(setupCidr);
      if (problem) {
        throw new Error(`setupCidr must be one address or a block of /24 to /32, such as 203.0.113.7/32: ${problem} (got: ${setupCidr})`);
      }
    }
    if (this.region.startsWith("$") || this.region.includes("${")) {
      throw new Error("the stack needs a concrete region (the AMI id is for one region)");
    }
    const bundlePath = resolve(props.bundlePath);
    const provision = readFileSync(join(bundlePath, "provision.sh"), "utf8");

    // A new VPC with one public subnet. No NAT gateway, no endpoints: nothing here costs money by the hour.
    const vpc = new ec2.Vpc(this, "Vpc", {
      maxAzs: 1,
      natGateways: 0,
      subnetConfiguration: [{ name: "public", subnetType: ec2.SubnetType.PUBLIC, cidrMask: 24 }],
    });

    // 80 from anywhere (certificate checks and the redirect to https). 443 from the setup address
    // while the owner account is not made yet, from anywhere after. Nothing else, so no SSH.
    const securityGroup = new ec2.SecurityGroup(this, "N8nSecurityGroup", {
      vpc,
      description: "n8n host: 80 for everyone, 443 for everyone or only the setup address",
      allowAllOutbound: true,
    });
    securityGroup.addIngressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(80), "http: certificate checks and redirect");
    securityGroup.addIngressRule(
      setupCidr ? ec2.Peer.ipv4(setupCidr) : ec2.Peer.anyIpv4(),
      ec2.Port.tcp(443),
      setupCidr ? "https: setup address only" : "https: everyone",
    );

    // The bundle (compose file, Caddyfile, scripts) is uploaded to the CDK asset bucket at deploy
    // and the instance downloads it. Reading it is the instance role's only S3 permission.
    const bundle = new s3Assets.Asset(this, "ServerBundle", { path: bundlePath });
    const bundleBucket = this.withoutAccount(bundle.s3BucketName);

    // The data volume: everything that must outlive the instance (the Compose, Postgres, n8n and Caddy
    // volumes of Docker) lives here, not on the root volume. The root volume is disposable.
    //
    // Contract for provision.sh: the volume appears on the t4g instance as an NVMe device.
    // The user data below has already attached it by the time the script starts, and exports
    // DATA_VOLUME_ID (for example vol-0abc...). Find it at
    //   /dev/disk/by-id/nvme-Amazon_Elastic_Block_Store_<DATA_VOLUME_ID without the dash>
    // format it ONLY when it holds no filesystem (a taken-over volume keeps its data), mount it at
    // /var/lib/lendloop and keep every Docker volume of Compose, Postgres, n8n and Caddy there.
    //
    // It is attached by the instance itself (aws ec2 attach-volume, retried), not by a
    // CloudFormation attachment: when the instance is replaced, CloudFormation makes the new
    // instance (and a new attachment) before it removes the old one, and an attachment to a volume
    // that is still attached to the old instance fails. Here the new instance waits until the old
    // one is gone and the volume is free. A first deploy and a destroy both work in order, because
    // the instance's user data names the volume: the volume is made first and removed last.
    //
    // The volume is in the subnet's zone and depends on nothing from the bundle or the user data,
    // so a bundle change replaces the instance and leaves this volume as it is. Daily snapshots
    // (tag Backup=daily) outlive a destroy; the volume itself goes with the stack.
    const dataVolume = new ec2.Volume(this, "DataVolume", {
      availabilityZone: this.availabilityZones[0],
      size: Size.gibibytes(10),
      volumeType: ec2.EbsDeviceVolumeType.GP3,
      encrypted: true,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    Tags.of(dataVolume).add("Backup", "daily");

    const role = new iam.Role(this, "N8nInstanceRole", {
      assumedBy: new iam.ServicePrincipal("ec2.amazonaws.com"),
      description: "n8n host: Session Manager, the server bundle, /lendloop/n8n parameters",
      managedPolicies: [iam.ManagedPolicy.fromAwsManagedPolicyName("AmazonSSMManagedInstanceCore")],
    });
    // Built from pseudo parameters, not this.account, so the template never holds the account id.
    // Read access to this one object, nothing else in the bucket.
    role.addToPolicy(
      new iam.PolicyStatement({
        actions: ["s3:GetObject"],
        resources: [`arn:${Aws.PARTITION}:s3:::${bundleBucket}/${bundle.s3ObjectKey}`],
      }),
    );
    role.addToPolicy(
      new iam.PolicyStatement({
        actions: ["ssm:GetParameter", "ssm:GetParameters", "ssm:GetParametersByPath"],
        resources: [`arn:${Aws.PARTITION}:ssm:${Aws.REGION}:${Aws.ACCOUNT_ID}:parameter${PARAMETER_PATH}/*`],
      }),
    );
    // The managed policy above allows ssm:GetParameter and ssm:GetParameters on every parameter of the account,
    // and IAM adds allows together, so the statement above narrows nothing by itself. An explicit deny wins over
    // any allow: the role can read nothing but its own parameters. A request for the path itself
    // (/lendloop/n8n/) matches the pattern below, so GetParametersByPath on it is not denied.
    role.addToPolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.DENY,
        actions: ["ssm:GetParameter", "ssm:GetParameters", "ssm:GetParametersByPath", "ssm:GetParameterHistory"],
        notResources: [`arn:${Aws.PARTITION}:ssm:${Aws.REGION}:${Aws.ACCOUNT_ID}:parameter${PARAMETER_PATH}/*`],
      }),
    );

    // Attach and look up this one volume. Describe calls cannot be limited to a resource.
    role.addToPolicy(
      new iam.PolicyStatement({
        actions: ["ec2:AttachVolume"],
        resources: [`arn:${Aws.PARTITION}:ec2:${Aws.REGION}:${Aws.ACCOUNT_ID}:volume/${dataVolume.volumeId}`],
      }),
    );
    role.addToPolicy(
      new iam.PolicyStatement({
        actions: ["ec2:AttachVolume"],
        resources: [`arn:${Aws.PARTITION}:ec2:${Aws.REGION}:${Aws.ACCOUNT_ID}:instance/*`],
        conditions: { StringEquals: { [`ec2:ResourceTag/${PROJECT_TAG.key}`]: PROJECT_TAG.value } },
      }),
    );
    role.addToPolicy(new iam.PolicyStatement({ actions: ["ec2:DescribeVolumes"], resources: ["*"] }));

    // The user data is the bundle's provision.sh, started with the location of the bundle. It holds
    // no secret: the script reads those from Parameter Store with the role above.
    const userData = ec2.UserData.forLinux();
    userData.addCommands(
      "set -euo pipefail",
      `export BUNDLE_S3_URI=${shellQuote(`s3://${bundleBucket}/${bundle.s3ObjectKey}`)}`,
      `export AWS_REGION=${shellQuote(this.region)}`,
      `export AWS_DEFAULT_REGION=${shellQuote(this.region)}`,
      `export PARAMETER_PATH=${shellQuote(`${PARAMETER_PATH}/`)}`,
      `export DATA_VOLUME_ID=${shellQuote(dataVolume.volumeId)}`,
      // Attach the data volume to this instance. On a replacement it is still attached to the old
      // instance for a while (until CloudFormation removes it), so retry for up to 30 minutes. The
      // Elastic IP also attaches shortly after boot, so network calls in this script retry too.
      //
      // A failed attach is invisible to CloudFormation: it reports success whether or not this part
      // worked (no CreationPolicy or cfn-signal on purpose: during a replacement the old instance holds
      // the volume until the update finishes, so waiting for a signal would deadlock). After every
      // deploy, run the post-deploy health check from the runbook (n8n answers on /healthz).
      "TOKEN=$(curl -fsS -X PUT http://169.254.169.254/latest/api/token -H 'X-aws-ec2-metadata-token-ttl-seconds: 300')",
      'INSTANCE_ID=$(curl -fsS -H "X-aws-ec2-metadata-token: $TOKEN" http://169.254.169.254/latest/meta-data/instance-id)',
      // The holder counts only in state "attached", not while it is still "attaching".
      'holder_of() { aws ec2 describe-volumes --volume-ids "$DATA_VOLUME_ID" --query "Volumes[0].Attachments[?State==\'attached\'].InstanceId | [0]" --output text 2>/dev/null || true; }',
      "holder=none",
      "for attempt in $(seq 1 90); do",
      '  holder=$(holder_of)',
      '  if [ "$holder" = "$INSTANCE_ID" ]; then break; fi',
      '  aws ec2 attach-volume --volume-id "$DATA_VOLUME_ID" --instance-id "$INSTANCE_ID" --device /dev/sdf >/dev/null 2>&1 || true',
      "  sleep 20",
      "done",
      '[ "$holder" = "$INSTANCE_ID" ] || holder=$(holder_of)',
      '[ "$holder" = "$INSTANCE_ID" ] || { echo "data volume $DATA_VOLUME_ID did not attach" >&2; exit 1; }',
      // The device is an NVMe by-id link; wait for it, and stop (before the bundle script) if it never shows.
      'DEV="/dev/disk/by-id/nvme-Amazon_Elastic_Block_Store_${DATA_VOLUME_ID//-/}"',
      'for attempt in $(seq 1 60); do [ -e "$DEV" ] && break; sleep 2; done',
      '[ -e "$DEV" ] || { echo "data volume device did not appear: $DEV" >&2; exit 1; }',
      stripShebang(provision),
    );

    // One t4g.small. userDataCausesReplacement is on, so any change to the user data (and therefore
    // to the bundle's contents) replaces the instance. The data is on its own volume and survives.
    const instance = new ec2.Instance(this, "N8nInstance", {
      instanceName: "lendloop-n8n",
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
      instanceType: new ec2.InstanceType("t4g.small"),
      machineImage: ec2.MachineImage.genericLinux({ [this.region]: amiId }, { userData }),
      userData,
      userDataCausesReplacement: true,
      securityGroup,
      role,
      // IMDSv2 only, and a hop limit of 1: the AL2023 image launches with 2 so that containers can reach the
      // metadata service, which would let the n8n containers (one bridge hop away) fetch this role's
      // credentials. With 1, only the host itself can. provision.sh and the user data run on the host.
      httpTokens: ec2.HttpTokens.REQUIRED,
      httpPutResponseHopLimit: 1,
      creditSpecification: ec2.CpuCredits.STANDARD,
      blockDevices: [
        {
          deviceName: "/dev/xvda",
          volume: ec2.BlockDeviceVolume.ebs(20, {
            volumeType: ec2.EbsDeviceVolumeType.GP3,
            encrypted: true,
            deleteOnTermination: true,
          }),
        },
      ],
    });
    // No key pair is set: there is no SSH. Shell access is Session Manager through the role.

    const eip = new ec2.CfnEIP(this, "N8nAddress", { domain: "vpc" });
    new ec2.CfnEIPAssociation(this, "N8nAddressAssociation", {
      allocationId: eip.attrAllocationId,
      instanceId: instance.instanceId,
    });

    // Daily snapshots of the data volume (tag Backup=daily), the last seven kept. They outlive
    // `cdk destroy`. The root volume is disposable and is not snapshotted.
    const dlmRole = new iam.Role(this, "SnapshotRole", {
      assumedBy: new iam.ServicePrincipal("dlm.amazonaws.com"),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName("service-role/AWSDataLifecycleManagerServiceRole"),
      ],
    });
    new dlm.CfnLifecyclePolicy(this, "DailySnapshots", {
      description: "lendloop n8n host daily snapshots keep 7",
      state: "ENABLED",
      executionRoleArn: dlmRole.roleArn,
      policyDetails: {
        policyType: "EBS_SNAPSHOT_MANAGEMENT",
        resourceTypes: ["VOLUME"],
        targetTags: [{ key: "Backup", value: "daily" }],
        schedules: [
          {
            name: "daily",
            copyTags: true,
            createRule: { interval: 24, intervalUnit: "HOURS", times: ["03:00"] },
            retainRule: { count: 7 },
            tagsToAdd: [{ key: PROJECT_TAG.key, value: PROJECT_TAG.value }],
          },
        ],
      },
    });

    // A mail when the instance's status checks fail for two minutes in a row.
    const alarmTopic = new sns.Topic(this, "AlarmTopic", { displayName: "lendloop n8n alarms" });
    alarmTopic.addSubscription(new subscriptions.EmailSubscription(alarmEmail));
    const statusAlarm = new cloudwatch.Alarm(this, "StatusCheckFailedAlarm", {
      alarmDescription: "The n8n host failed its EC2 status checks for 2 minutes",
      metric: new cloudwatch.Metric({
        namespace: "AWS/EC2",
        metricName: "StatusCheckFailed",
        dimensionsMap: { InstanceId: instance.instanceId },
        statistic: "Maximum",
        period: Duration.minutes(1),
      }),
      threshold: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      evaluationPeriods: 2,
      datapointsToAlarm: 2,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });
    statusAlarm.addAlarmAction(new cloudwatchActions.SnsAction(alarmTopic));

    // Two monthly cost budgets on the cost allocation tag Project=lendloop. They only see spend
    // from the day after the tag is activated in Billing. The 20 USD budget also warns on forecast.
    this.addBudget("Budget10", "lendloop-monthly-10-usd", 10, budgetEmail, false);
    this.addBudget("Budget20", "lendloop-monthly-20-usd", 20, budgetEmail, true);

    new CfnOutput(this, "ElasticIp", {
      value: eip.ref,
      description: "Point the n8n DNS A record (DNS only) at this address",
    });
    new CfnOutput(this, "InstanceId", { value: instance.instanceId });
    new CfnOutput(this, "DataVolumeId", { value: dataVolume.volumeId });

    Tags.of(this).add(PROJECT_TAG.key, PROJECT_TAG.value);
  }

  /**
   * The asset bucket name holds the account id and region when the stack's environment is concrete.
   * Swap them for pseudo parameters so that the template (and so the user data and the role policy)
   * never carries the account id; CloudFormation fills it in at deploy.
   */
  private withoutAccount(value: string): string {
    const resolved: unknown = this.resolve(value);
    if (typeof resolved !== "string") return value;
    let out = resolved;
    if (!Token.isUnresolved(this.account)) out = out.split(this.account).join("${AWS::AccountId}");
    out = out.split(this.region).join("${AWS::Region}");
    return out.includes("${AWS::") ? Fn.sub(out) : out;
  }

  private addBudget(id: string, name: string, limit: number, email: string, alsoForecast: boolean): void {
    const subscribers = [{ subscriptionType: "EMAIL", address: email }];
    const notification = (notificationType: string) => ({
      notification: {
        notificationType,
        comparisonOperator: "GREATER_THAN",
        threshold: 100,
        thresholdType: "PERCENTAGE",
      },
      subscribers,
    });
    new budgets.CfnBudget(this, id, {
      budget: {
        budgetName: name,
        budgetType: "COST",
        timeUnit: "MONTHLY",
        budgetLimit: { amount: limit, unit: "USD" },
        // User-defined cost allocation tags carry the "user:" prefix in Budgets.
        filterExpression: { tags: { key: `user:${PROJECT_TAG.key}`, values: [PROJECT_TAG.value] } },
        metrics: ["UnblendedCost"],
      },
      notificationsWithSubscribers: alsoForecast
        ? [notification("ACTUAL"), notification("FORECASTED")]
        : [notification("ACTUAL")],
    });
  }
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function stripShebang(script: string): string {
  return script.replace(/^#![^\n]*\n/, "");
}
