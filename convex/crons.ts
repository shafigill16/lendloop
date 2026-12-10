import { cronJobs } from "convex/server";
import { internal } from "./_generated/api";

const crons = cronJobs();

// Puts notifications that have been waiting too long back in the queue, so one that was queued
// before the link to n8n was set up, or whose scheduled try was lost, still goes out.
crons.interval(
  "send notifications that are overdue",
  { minutes: 10 },
  internal.outbox.sweep,
);

export default crons;
