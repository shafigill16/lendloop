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

// One audit row for one use of the link: the admin who used it, and the admin it was used as, which
// is the same account.
export const recordUse = adminMutation({
  args: {},
  handler: async (ctx) => {
    await writeAudit(ctx, {
      actorId: ctx.user._id,
      action: "reviewer.link_used",
      targetType: "user",
      targetId: ctx.user._id,
    });
    return null;
  },
});
