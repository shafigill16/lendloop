import { writeAudit } from "./lib/audit";
import { adminMutation } from "./lib/functions";

// The private reviewer link (app/api/reviewer) signs a visitor in as the demo admin. The route that
// does it has no way into Convex's internal functions, so the browser reports the use itself, once
// it is signed in. That is why this is an admin-only mutation: the demo account, signed in by the
// link, is the one that calls it.
//
// The link never makes anyone an admin. The demo account is made one by the operator, from the
// command line (operator:grantAdmin), and without that this refuses, and writes nothing.
//
// What an entry means: the link was used through the accept page, by someone who got as far as a
// session. It does not prove that nobody used the link some other way. Whoever holds the code can
// fetch a sign-in token from the route and redeem it without running the page, and then nothing is
// written here. That use still leaves the route's own line in the host's logs ("a sign-in token was
// issued"), and what the demo admin then does as an admin is audited one change at a time.

// How long one row stands for. Any admin session can call recordUse, the demo account's included,
// so without this it could append rows without end and push everything else out of the 100 the
// audit tab shows. A second use inside the minute is, for the log's purpose, the same use. (Two
// reviewers who open the link within a minute of each other, both as the demo account, are
// therefore one entry; the route's own line, one for each token issued, still counts both.)
const ROW_WINDOW_MS = 60_000;

// One audit row for one use of the link: the admin who used it, and the admin it was used as, which
// is the same account. Skipped when this admin already has one for the link under a minute old.
export const recordUse = adminMutation({
  args: {},
  handler: async (ctx) => {
    const now = Date.now();
    // Newest first, and no further back than the minute: nothing older can hold this call back, so
    // the scan stops at the first row that is, and reads only what was written in the last minute.
    for await (const row of ctx.db.query("auditLog").order("desc")) {
      if (now - row._creationTime >= ROW_WINDOW_MS) break;
      if (row.action === "reviewer.link_used" && row.actorId === ctx.user._id) {
        return null;
      }
    }
    await writeAudit(ctx, {
      actorId: ctx.user._id,
      action: "reviewer.link_used",
      targetType: "user",
      targetId: ctx.user._id,
    });
    return null;
  },
});
