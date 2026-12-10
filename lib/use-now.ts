import { useEffect, useState } from "react";

// The time now, in milliseconds, brought up to date every `intervalMs` for as long as the
// component is on the screen. A page that says "2 minutes ago" gives it as the `now` of
// formatAgo, so its labels move on while the page stays open, without a reason to redraw it.
export function useNow(intervalMs: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
}
