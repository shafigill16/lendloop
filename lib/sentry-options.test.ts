import { describe, expect, it } from "vitest";
import { sentryIngestHost, sentryOptions } from "./sentry-options";

describe("sentryOptions", () => {
  it("switches user information off", () => {
    expect(sentryOptions.dataCollection.userInfo).toBe(false);
  });

  it("collects no cookies", () => {
    expect(sentryOptions.dataCollection.cookies).toBe(false);
  });

  it("collects no request or response bodies", () => {
    expect(sentryOptions.dataCollection.httpBodies).toEqual([]);
  });

  it("denies the forwarded-address and user headers both ways", () => {
    const { httpHeaders } = sentryOptions.dataCollection;
    for (const term of ["forwarded", "-ip", "remote-", "via", "-user"]) {
      expect(httpHeaders.request.deny).toContain(term);
      expect(httpHeaders.response.deny).toContain(term);
    }
  });

  it("denies the reviewer code and token query parameters", () => {
    const deny = sentryOptions.dataCollection.urlQueryParams.deny;
    expect(deny).toContain("code");
    expect(deny).toContain("token");
  });

  it("keeps the other collected categories off", () => {
    const { genAI, databaseQueryData, graphQL } = sentryOptions.dataCollection;
    expect(genAI).toEqual({ inputs: false, outputs: false });
    expect(databaseQueryData).toBe(false);
    expect(graphQL).toEqual({ document: false, variables: false });
  });

  it("keeps stack-frame variables, queue arguments and MCP content out", () => {
    const { stackFrameVariables, queues, mcp } = sentryOptions.dataCollection;
    expect(stackFrameVariables).toBe(false);
    expect(queues).toBe(false);
    expect(mcp).toEqual({ inputs: false, outputs: false });
  });

  it("samples at most a tenth of traces", () => {
    expect(sentryOptions.tracesSampleRate).toBeGreaterThan(0);
    expect(sentryOptions.tracesSampleRate).toBeLessThanOrEqual(0.1);
  });

  it("has no session replay and no deprecated personal-data switch", () => {
    const options = sentryOptions as Record<string, unknown>;
    expect(options.replaysSessionSampleRate ?? 0).toBe(0);
    expect(options.replaysOnErrorSampleRate ?? 0).toBe(0);
    expect(options.integrations).toBeUndefined();
    expect(options.sendDefaultPii).toBeUndefined();
  });

  it("scrubs events before they are sent", () => {
    expect(typeof sentryOptions.beforeSend).toBe("function");
    expect(typeof sentryOptions.beforeSendTransaction).toBe("function");
  });

  it("has no DSN when NEXT_PUBLIC_SENTRY_DSN is unset (local and CI), so init is skipped", () => {
    expect(process.env.NEXT_PUBLIC_SENTRY_DSN).toBeUndefined();
    expect(sentryOptions.dsn).toBeUndefined();
  });
});

describe("sentryIngestHost", () => {
  it("is the host of the DSN", () => {
    expect(sentryIngestHost("https://publickey@o123.ingest.sentry.io/456")).toBe(
      "o123.ingest.sentry.io",
    );
    expect(sentryIngestHost("https://publickey@o123.ingest.de.sentry.io/456")).toBe(
      "o123.ingest.de.sentry.io",
    );
  });

  it("keeps a port", () => {
    expect(sentryIngestHost("http://publickey@sentry.example:9000/1")).toBe("sentry.example:9000");
  });

  it("is undefined when unset, empty or malformed", () => {
    expect(sentryIngestHost(undefined)).toBeUndefined();
    expect(sentryIngestHost("")).toBeUndefined();
    expect(sentryIngestHost("   ")).toBeUndefined();
    expect(sentryIngestHost("not a dsn")).toBeUndefined();
    expect(sentryIngestHost("o123.ingest.sentry.io")).toBeUndefined();
    expect(sentryIngestHost("ftp://publickey@o123.ingest.sentry.io/1")).toBeUndefined();
    expect(sentryIngestHost("https://")).toBeUndefined();
  });
});
