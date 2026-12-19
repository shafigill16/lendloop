// What next.config.ts hands to Sentry's build plugin: source maps go up only when a token is set,
// the plugin's own usage reports are off, and there is no tunnel route (browser reports go straight
// to Sentry's ingest host, which the content security policy allows). The plugin is replaced by a
// recorder, and the config is loaded afresh for each case because it reads the environment when
// the module loads.
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

const { withSentryConfig } = vi.hoisted(() => ({
  withSentryConfig: vi.fn<(config: unknown, options: unknown) => unknown>((config) => config),
}));
vi.mock("@sentry/nextjs/config", () => ({ withSentryConfig }));

type Options = {
  org?: string;
  project?: string;
  authToken?: string;
  sourcemaps: { upload: boolean };
  telemetry: boolean;
  tunnelRoute?: unknown;
};

// A made-up value, in no way a real token.
const TOKEN = "not-a-real-token";

async function optionsGivenToSentry(): Promise<Options> {
  vi.resetModules();
  withSentryConfig.mockClear();
  await import("../next.config");
  expect(withSentryConfig).toHaveBeenCalledOnce();
  return withSentryConfig.mock.calls[0][1] as Options;
}

describe("the Sentry build options in next.config.ts", () => {
  beforeEach(() => {
    vi.stubEnv("SENTRY_ORG", "an-org");
    vi.stubEnv("SENTRY_PROJECT", "a-project");
  });
  afterEach(() => vi.unstubAllEnvs());

  test("upload source maps when a token is set", async () => {
    vi.stubEnv("SENTRY_AUTH_TOKEN", TOKEN);
    const options = await optionsGivenToSentry();
    expect(options.authToken).toBe(TOKEN);
    expect(options.sourcemaps).toEqual({ upload: true });
    expect(options.org).toBe("an-org");
    expect(options.project).toBe("a-project");
  });

  test.each([undefined, ""])("upload nothing when the token is %j", async (value) => {
    vi.stubEnv("SENTRY_AUTH_TOKEN", value as string);
    const options = await optionsGivenToSentry();
    expect(options.authToken).toBeUndefined();
    expect(options.sourcemaps).toEqual({ upload: false });
  });

  test("switch the plugin's own telemetry off, with or without a token", async () => {
    vi.stubEnv("SENTRY_AUTH_TOKEN", TOKEN);
    expect((await optionsGivenToSentry()).telemetry).toBe(false);
    vi.stubEnv("SENTRY_AUTH_TOKEN", "");
    expect((await optionsGivenToSentry()).telemetry).toBe(false);
  });

  test("set no tunnel route, with or without a token", async () => {
    vi.stubEnv("SENTRY_AUTH_TOKEN", TOKEN);
    expect(await optionsGivenToSentry()).not.toHaveProperty("tunnelRoute");
    vi.stubEnv("SENTRY_AUTH_TOKEN", "");
    expect(await optionsGivenToSentry()).not.toHaveProperty("tunnelRoute");
  });
});
