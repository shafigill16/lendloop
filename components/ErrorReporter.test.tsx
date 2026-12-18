import { beforeEach, describe, expect, test, vi } from "vitest";

const { reportError } = vi.hoisted(() => ({ reportError: vi.fn() }));
vi.mock("@/lib/sentry-report", () => ({ reportError }));
// Effects do not run when a component is called directly: run them at once.
vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useEffect: (effect: () => void) => effect(),
}));

import { ErrorReporter } from "./ErrorReporter";

describe("ErrorReporter", () => {
  beforeEach(() => reportError.mockClear());

  test("reports the error it is given and draws nothing", () => {
    const error = new Error("boom");
    expect(ErrorReporter({ error })).toBeNull();
    expect(reportError).toHaveBeenCalledExactlyOnceWith(error);
  });
});
