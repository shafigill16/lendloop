// Reads the public Amazon Linux 2023 arm64 AMI id for one region and writes it to ami.json.
//
//   node bin/pin-ami.mjs --profile <name> --region us-east-1
//
// Run on purpose, never by CI. Nothing here changes anything in AWS: it calls `aws ssm get-parameter`
// on a public Amazon parameter. The stack takes the id from ami.json, so a deploy never picks up a
// newer image by itself: a new AMI replaces the instance (the data volume, with the database on it,
// is kept and taken over by the new one), so it is done on purpose. The AMI id is
// not a secret.
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const PARAMETER = "/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-arm64";

export function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--profile" || a === "--region") {
      const value = argv[i + 1];
      if (!value || value.startsWith("--")) throw new Error(`${a} needs a value`);
      out[a.slice(2)] = value;
      i += 1;
    } else {
      throw new Error(`unknown argument: ${a}`);
    }
  }
  if (!out.profile) throw new Error("missing --profile <name>");
  if (!out.region) throw new Error("missing --region <region>");
  return out;
}

export function parseAmiId(text) {
  const id = String(text).trim();
  if (!/^ami-[0-9a-f]{8,17}$/.test(id)) throw new Error(`not an AMI id: ${JSON.stringify(id)}`);
  return id;
}

function main() {
  const { profile, region } = parseArgs(process.argv.slice(2));
  const value = execFileSync(
    "aws",
    [
      "ssm", "get-parameter",
      "--name", PARAMETER,
      "--query", "Parameter.Value",
      "--output", "text",
      "--profile", profile,
      "--region", region,
    ],
    { encoding: "utf8" },
  );
  const pin = {
    region,
    amiId: parseAmiId(value),
    architecture: "arm64",
    source: PARAMETER,
    pinnedOn: new Date().toISOString().slice(0, 10),
  };
  const file = join(dirname(fileURLToPath(import.meta.url)), "..", "ami.json");
  writeFileSync(file, `${JSON.stringify(pin, null, 2)}\n`);
  console.log(`pinned ${pin.amiId} for ${region} in ${file}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
