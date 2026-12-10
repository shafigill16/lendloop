import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

// There is no browser here, so React's two hooks are replaced by stand-ins that hand the test what
// the hook gave them: useState keeps a first value and a setter, and useEffect gives back the
// function it was asked to run, to be run by hand.
const react = vi.hoisted(() => ({
  setNow: vi.fn(),
  effect: undefined as (() => () => void) | undefined,
  deps: undefined as readonly unknown[] | undefined,
}));

vi.mock("react", () => ({
  useState: (first: () => number) => [first(), react.setNow],
  useEffect: (effect: () => () => void, deps: readonly unknown[]) => {
    react.effect = effect;
    react.deps = deps;
  },
}));

import { useNow } from "./use-now";

const START = Date.UTC(2026, 11, 12, 12, 0, 0);

beforeEach(() => {
  vi.useFakeTimers({ now: START });
  react.setNow.mockClear();
  react.effect = undefined;
  react.deps = undefined;
});

afterEach(() => {
  vi.useRealTimers();
});

// A component that does nothing but use the hook, and gives back what the hook gave it.
function Probe({ intervalMs }: { intervalMs: number }) {
  return useNow(intervalMs);
}

// Draws the probe, then runs its effect the way React does once the component is on the screen.
// Gives back what the hook gave the probe, and what React runs when the component goes away.
function mount(intervalMs: number): { now: number; unmount: () => void } {
  const now = Probe({ intervalMs });
  if (react.effect === undefined) throw new Error("useNow set up no effect");
  return { now, unmount: react.effect() };
}

describe("useNow", () => {
  test("starts at the current time", () => {
    expect(mount(30_000).now).toBe(START);
  });

  test("gives the current time again each time the interval has passed", () => {
    mount(30_000);
    vi.advanceTimersByTime(29_999);
    expect(react.setNow).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(react.setNow).toHaveBeenLastCalledWith(START + 30_000);
    vi.advanceTimersByTime(30_000);
    expect(react.setNow).toHaveBeenLastCalledWith(START + 60_000);
    expect(react.setNow).toHaveBeenCalledTimes(2);
  });

  // A page left open overnight must not keep a timer running once it has been closed.
  test("stops when the component goes away", () => {
    const { unmount } = mount(30_000);
    vi.advanceTimersByTime(30_000);
    expect(react.setNow).toHaveBeenCalledTimes(1);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(10 * 60_000);
    expect(react.setNow).toHaveBeenCalledTimes(1);
  });

  test("runs one timer, however long it has been going", () => {
    mount(30_000);
    vi.advanceTimersByTime(5 * 60_000);
    expect(vi.getTimerCount()).toBe(1);
  });

  // The effect depends on the interval alone, so React starts it again only when that changes.
  test("starts again when the interval changes", () => {
    Probe({ intervalMs: 30_000 });
    expect(react.deps).toEqual([30_000]);
    Probe({ intervalMs: 5_000 });
    expect(react.deps).toEqual([5_000]);
  });
});
