import { describe, expect, it, vi } from "vitest";
import { initSentry } from "./sentry-init";
import { buildSentryOptions } from "./sentry-options";

describe("initSentry", () => {
  it("does not call init when there is no DSN, so nothing is sent", () => {
    const init = vi.fn();
    expect(initSentry(init, buildSentryOptions(undefined))).toBe(false);
    expect(initSentry(init, buildSentryOptions(""))).toBe(false);
    expect(init).not.toHaveBeenCalled();
  });

  it("calls init once with the options when a DSN is set", () => {
    const init = vi.fn();
    const options = buildSentryOptions("https://publickey@o1.ingest.sentry.io/2");
    expect(initSentry(init, options)).toBe(true);
    expect(init).toHaveBeenCalledExactlyOnceWith(options);
  });
});
