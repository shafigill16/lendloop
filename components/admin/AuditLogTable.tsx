"use client";

import { useQuery } from "convex/react";
import { api } from "@/convex/_generated/api";
import type { AuditEntry } from "@/convex/admin";
import type { AuditAction } from "@/convex/lib/audit";
import { EmptyState, TableSkeleton } from "@/components/admin/TableStates";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { formatDateTime } from "@/lib/date-only";

// What each action the server logs reads as. Written for every one of them, so a new action
// cannot be added without saying how it reads here.
const ACTION_LABELS: Record<AuditAction, string> = {
  "tool.removed": "Listing removed",
  "user.trusted": "Trusted Lender added",
  "user.untrusted": "Trusted Lender removed",
  "user.admin_granted": "Admin granted",
  "user.admin_revoked": "Admin revoked",
  "automation.retried": "Notification retried",
  "automation.reminders_run": "Overdue reminders run",
  "automation.paused": "Notifications paused",
  "automation.resumed": "Notifications resumed",
  "reviewer.link_used": "Reviewer link used",
};

// An action this page has no words for is shown as it was stored rather than hidden.
export function actionLabel(action: string): string {
  return Object.hasOwn(ACTION_LABELS, action)
    ? ACTION_LABELS[action as AuditAction]
    : action;
}

const TARGET_LABELS: Record<AuditEntry["targetType"], string> = {
  tool: "Listing",
  user: "User",
  loan: "Loan",
  automation: "Automation",
};

// A log entry without a reason, which is every one but a removal. The dash is for the eyes; a
// screen reader gets the words.
function Reason({ reason }: { reason: string | undefined }) {
  if (!reason) {
    return (
      <>
        <span aria-hidden="true" className="text-muted-foreground">
          -
        </span>
        <span className="sr-only">No reason given</span>
      </>
    );
  }
  return reason;
}

// The most recent changes admins and the operator made to other people's data, newest first:
// when, who, what, to what, and why. The target is shown by name, never by id. Times are written
// on the viewer's own clock.
export function AuditLogTable() {
  const entries = useQuery(api.admin.auditLog);

  return (
    <div className="flex flex-col gap-4">
      <p className="text-sm text-muted-foreground">
        The most recent changes made by admins and by the operator, newest
        first. Times are in your time zone.
      </p>

      {entries === undefined ? (
        <TableSkeleton label="Loading the audit log" />
      ) : entries.length === 0 ? (
        <EmptyState>Nothing has been logged yet.</EmptyState>
      ) : (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Time</TableHead>
              <TableHead>Who</TableHead>
              <TableHead>Action</TableHead>
              <TableHead>Target</TableHead>
              <TableHead>Reason</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {entries.map((entry) => (
              <TableRow key={entry._id}>
                <TableCell className="align-top">
                  <time dateTime={new Date(entry.at).toISOString()}>
                    {formatDateTime(entry.at)}
                  </time>
                </TableCell>
                <TableCell className="align-top whitespace-normal wrap-anywhere">
                  {entry.actorName}
                </TableCell>
                <TableCell className="align-top">
                  {actionLabel(entry.action)}
                </TableCell>
                <TableCell className="align-top whitespace-normal wrap-anywhere">
                  <span className="text-muted-foreground">
                    {TARGET_LABELS[entry.targetType]}
                  </span>{" "}
                  <span className="font-medium">{entry.targetLabel}</span>
                </TableCell>
                <TableCell className="align-top whitespace-pre-line wrap-anywhere">
                  <Reason reason={entry.reason} />
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </div>
  );
}
