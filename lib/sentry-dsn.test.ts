import { describe, expect, it } from "vitest";
import { sentryIngestOrigin } from "./sentry-dsn";

describe("sentryIngestOrigin", () => {
  it("is the origin of the DSN, scheme included", () => {
    expect(sentryIngestOrigin("https://publickey@o123.ingest.sentry.io/456")).toBe(
      "https://o123.ingest.sentry.io",
    );
    expect(sentryIngestOrigin("https://publickey@o123.ingest.de.sentry.io/456")).toBe(
      "https://o123.ingest.de.sentry.io",
    );
  });

  it("keeps the scheme and port of a DSN that is not https on 443", () => {
    expect(sentryIngestOrigin("http://publickey@sentry.example:9000/1")).toBe(
      "http://sentry.example:9000",
    );
  });

  it("holds no key and no project path", () => {
    const origin = sentryIngestOrigin("https://publickey@o123.ingest.sentry.io/456");
    expect(origin).not.toContain("publickey");
    expect(origin).not.toContain("456");
  });

  it("is undefined when unset, empty or malformed", () => {
    expect(sentryIngestOrigin(undefined)).toBeUndefined();
    expect(sentryIngestOrigin("")).toBeUndefined();
    expect(sentryIngestOrigin("   ")).toBeUndefined();
    expect(sentryIngestOrigin("not a dsn")).toBeUndefined();
    expect(sentryIngestOrigin("o123.ingest.sentry.io")).toBeUndefined();
    expect(sentryIngestOrigin("ftp://publickey@o123.ingest.sentry.io/1")).toBeUndefined();
    expect(sentryIngestOrigin("https://")).toBeUndefined();
  });
});
