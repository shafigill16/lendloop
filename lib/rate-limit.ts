// A small request limiter and the address it counts by, used by the private reviewer link
// (app/api/reviewer/route.ts). Nothing here knows about the link.

export type RateLimiter = {
  // Whether `key` may make one more request at `now` (milliseconds), and counts it when it may.
  // A refused request is not counted.
  allow(key: string, now: number): boolean;
  // How many keys are being remembered.
  size(): number;
};

// A limit of `limit` requests in any `windowMs` for each key, kept in this process's memory. That
// makes it best effort, and it is meant to be read that way: a serverless host runs several
// copies of the route, each with a count of its own, and a copy that starts again starts at
// nothing. It slows someone guessing at a code from one address; the length and randomness of
// the code are what stop the guessing. At most `maxKeys` keys are remembered, so a flood of
// made-up addresses cannot fill the memory: the ones quiet for a whole window go first, then the
// ones quiet for longest, and a key that is forgotten starts again from nothing.
export function createRateLimiter(options: {
  limit: number;
  windowMs: number;
  maxKeys: number;
}): RateLimiter {
  const { limit, windowMs, maxKeys } = options;
  // Each key's allowed requests, as times, oldest first. A key is put back at the end of the map
  // each time it is used, so the first key in the map is the one quiet for longest.
  const uses = new Map<string, number[]>();

  function forget(now: number): void {
    for (const [key, times] of uses) {
      if (now - times[times.length - 1] >= windowMs) uses.delete(key);
    }
    while (uses.size > maxKeys) {
      const quietest = uses.keys().next();
      if (quietest.done) break;
      uses.delete(quietest.value);
    }
  }

  return {
    allow(key, now) {
      const recent = (uses.get(key) ?? []).filter((time) => now - time < windowMs);
      const allowed = recent.length < limit;
      if (allowed) recent.push(now);
      uses.delete(key);
      if (recent.length > 0) uses.set(key, recent);
      if (uses.size > maxKeys) forget(now);
      return allowed;
    },
    size: () => uses.size,
  };
}

// The longest an address is kept, so what is remembered for each stays small.
const MAX_ADDRESS_LENGTH = 64;

// Who is asking, as the host reports it: the first address in x-forwarded-for, else x-real-ip. Vercel
// overwrites x-forwarded-for with the address of the connection (its request-header docs say it does
// this to stop spoofing), so a visitor cannot choose it; anywhere else, check that the host does
// the same before relying on it. Requests that say nothing share the one name "unknown".
export function clientAddress(headers: Headers): string {
  const forwarded = headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  const real = headers.get("x-real-ip")?.trim();
  return (forwarded || real || "unknown").slice(0, MAX_ADDRESS_LENGTH);
}
