import { describe, expect, it } from "vitest";
import { PARAMETER, parseAmiId, parseArgs } from "../bin/pin-ami.mjs";

describe("pin-ami parseArgs", () => {
  it("reads --profile and --region in any order", () => {
    expect(parseArgs(["--profile", "p", "--region", "us-east-1"])).toEqual({ profile: "p", region: "us-east-1" });
    expect(parseArgs(["--region", "eu-west-1", "--profile", "q"])).toEqual({ profile: "q", region: "eu-west-1" });
  });

  it("needs both flags", () => {
    expect(() => parseArgs(["--region", "us-east-1"])).toThrow(/--profile/);
    expect(() => parseArgs(["--profile", "p"])).toThrow(/--region/);
    expect(() => parseArgs([])).toThrow(/--profile/);
  });

  it("refuses a flag without a value, or one followed by another flag", () => {
    expect(() => parseArgs(["--profile"])).toThrow(/needs a value/);
    expect(() => parseArgs(["--profile", "--region", "us-east-1"])).toThrow(/needs a value/);
  });

  it("refuses anything it does not know", () => {
    expect(() => parseArgs(["--profile", "p", "--region", "r", "--yes"])).toThrow(/unknown argument/);
    expect(() => parseArgs(["deploy"])).toThrow(/unknown argument/);
  });
});

describe("pin-ami parseAmiId", () => {
  it("accepts an AMI id, with the newline the CLI prints", () => {
    expect(parseAmiId("ami-0b9649a2b81396507\n")).toBe("ami-0b9649a2b81396507");
    expect(parseAmiId("ami-01234567")).toBe("ami-01234567");
  });

  it.each(["", "None", "ami-", "ami-XYZ", "ami-0123456", "ami-0123456789abcdef01", "i-0b9649a2b81396507", "ami-0b96 49a2"])(
    "refuses %j",
    (text) => {
      expect(() => parseAmiId(text)).toThrow(/not an AMI id/);
    },
  );
});

describe("pin-ami parameter", () => {
  it("reads the public arm64 Amazon Linux 2023 parameter", () => {
    expect(PARAMETER).toBe("/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-arm64");
  });
});
