import { beforeEach, describe, expect, test, vi } from "vitest";

const { reportError } = vi.hoisted(() => ({ reportError: vi.fn() }));
vi.mock("@/lib/sentry-report", () => ({ reportError }));
// Effects do not run when a component is called directly: run them at once, and keep the
// dependency array each call was given.
const { dependencies } = vi.hoisted(() => ({ dependencies: [] as unknown[][] }));
vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useEffect: (effect: () => void, deps: unknown[]) => {
    dependencies.push(deps);
    effect();
  },
}));

import { ErrorReporter } from "./ErrorReporter";

describe("ErrorReporter", () => {
  beforeEach(() => {
    reportError.mockClear();
    dependencies.length = 0;
  });

  test("reports the error it is given and draws nothing", () => {
    const error = new Error("boom");
    expect(ErrorReporter({ error })).toBeNull();
    expect(reportError).toHaveBeenCalledExactlyOnceWith(error);
  });

  // Once per error: the effect runs again only when the error itself changes.
  test("runs its effect again only when the error changes", () => {
    const error = new Error("boom");
    ErrorReporter({ error });
    expect(dependencies).toEqual([[error]]);
    expect(dependencies[0][0]).toBe(error);
  });
});
