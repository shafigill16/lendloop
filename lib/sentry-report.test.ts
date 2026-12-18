import { beforeEach, describe, expect, it, vi } from "vitest";

const { captureException } = vi.hoisted(() => ({ captureException: vi.fn() }));
vi.mock("@sentry/nextjs", () => ({ captureException }));

import { reportError } from "./sentry-report";

describe("reportError", () => {
  beforeEach(() => captureException.mockClear());

  it("sends nothing when no DSN is set", () => {
    reportError(new Error("boom"), undefined);
    reportError(new Error("boom"), "");
    expect(captureException).not.toHaveBeenCalled();
  });

  it("captures the error when a DSN is set", () => {
    const error = new Error("boom");
    reportError(error, "https://publickey@o1.ingest.sentry.io/2");
    expect(captureException).toHaveBeenCalledExactlyOnceWith(error);
  });
});
