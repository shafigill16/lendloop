// What next.config.ts sends for the reviewer link and its accept page, worked out the way Next
// works it out: every rule whose source matches the path, in the order they are listed, and the
// last one wins for a header that two of them set ("Header Overriding Behavior" in Next's headers
// docs; applied in dist/server/lib/router-utils/resolve-routes.js).
//
// The rules are needed because a route cannot set these headers itself: Next puts the config's
// headers on the response first (dist/server/lib/router-server.js), and then adds a header from a
// route's own Response only when the response has none of that name yet
// (dist/server/send-response.js). So the global Referrer-Policy would beat the route's own.
//
// This file imports Next's own internals (the two helpers below), so a Next upgrade can break the
// imports. Next is pinned to an exact version in package.json, which limits that; when the version
// is raised on purpose, re-read the files named above and fix the imports here.
import { modifyRouteRegex } from "next/dist/lib/redirect-status";
import { getPathMatch } from "next/dist/shared/lib/router/utils/path-match";
import { describe, expect, test, vi } from "vitest";

// The config goes through Sentry's build plugin on its way out; here it is the plain object that
// the plugin is given.
vi.mock("@sentry/nextjs/config", () => ({
  withSentryConfig: (config: unknown) => config,
}));

import config from "../next.config";

type Rule = { source: string; headers: Array<{ key: string; value: string }> };

async function rules(): Promise<Rule[]> {
  return await (config as unknown as { headers: () => Promise<Rule[]> }).headers();
}

// The headers a path gets from a list of rules, by lower-case name.
function sentFor(list: Rule[], path: string): Record<string, string> {
  const sent: Record<string, string> = {};
  for (const rule of list) {
    // The options Next builds its own header routes with (buildCustomRoute in
    // dist/server/lib/router-utils/filesystem.js), which let "/" match "/:path*".
    const matches = getPathMatch(rule.source, {
      strict: true,
      removeUnnamedParams: true,
      regexModifier: (regex) => modifyRouteRegex(regex),
    });
    if (!matches(path)) continue;
    for (const { key, value } of rule.headers) sent[key.toLowerCase()] = value;
  }
  return sent;
}

describe("the headers next.config.ts sends", () => {
  test.each(["/", "/tools", "/tools/k17abc", "/admin", "/privacy", "/sign-in", "/reviewer"])(
    "send an ordinary page like %s the global Referrer-Policy, and no Cache-Control of their own",
    async (path) => {
      const sent = sentFor(await rules(), path);
      expect(sent["referrer-policy"]).toBe("strict-origin-when-cross-origin");
      expect(sent["cache-control"]).toBeUndefined();
    },
  );

  test("send the reviewer link no-referrer, from a rule that comes after the global one", async () => {
    const list = await rules();

    expect(sentFor(list, "/api/reviewer")["referrer-policy"]).toBe("no-referrer");

    const global = list.findIndex((rule) => rule.source === "/:path*");
    const link = list.findIndex((rule) => rule.source === "/api/reviewer");
    expect(global).toBeGreaterThanOrEqual(0);
    expect(link).toBeGreaterThan(global);
  });

  test("send the accept page no-referrer and no-store, from a rule that comes after the global one", async () => {
    const list = await rules();

    const sent = sentFor(list, "/reviewer/accept");
    expect(sent["referrer-policy"]).toBe("no-referrer");
    expect(sent["cache-control"]).toBe("no-store");

    const global = list.findIndex((rule) => rule.source === "/:path*");
    const accept = list.findIndex((rule) => rule.source === "/reviewer/accept");
    expect(global).toBeGreaterThanOrEqual(0);
    expect(accept).toBeGreaterThan(global);
  });

  // Why the order matters, shown with the same rules the other way round: the global rule then
  // matches last and wins, which is what would happen to a rule placed before it.
  test("would lose both to the global rule if they came before it", async () => {
    const list = (await rules()).reverse();

    expect(sentFor(list, "/api/reviewer")["referrer-policy"]).toBe(
      "strict-origin-when-cross-origin",
    );
    expect(sentFor(list, "/reviewer/accept")["referrer-policy"]).toBe(
      "strict-origin-when-cross-origin",
    );
  });

  test.each(["/api/reviewer", "/reviewer/accept"])(
    "keep every other global header on %s",
    async (path) => {
      const list = await rules();
      const sent = sentFor(list, path);
      const everyPage = sentFor(list, "/tools");
      for (const [name, value] of Object.entries(everyPage)) {
        if (name === "referrer-policy") continue;
        expect(sent[name], name).toBe(value);
      }
      // The ones that matter most, spelled out so a change to the global set shows up here too.
      expect(sent["strict-transport-security"]).toContain("max-age=");
      expect(sent["x-content-type-options"]).toBe("nosniff");
      expect(sent["x-frame-options"]).toBe("DENY");
    },
  );

  test.each(["/api/reviewers", "/api/reviewer/extra", "/reviewer/accepted", "/reviewer/accept/more"])(
    "leave the paths beside them alone: %s",
    async (path) => {
      const sent = sentFor(await rules(), path);
      expect(sent["referrer-policy"]).toBe("strict-origin-when-cross-origin");
      expect(sent["cache-control"]).toBeUndefined();
    },
  );
});
