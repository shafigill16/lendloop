"use client";

import { useState, type ComponentProps, type ReactNode } from "react";
import { useMutation, useQuery } from "convex/react";
import { InfoIcon, PauseIcon, type LucideIcon } from "lucide-react";
import { toast } from "sonner";
import { api } from "@/convex/_generated/api";
import type { Id } from "@/convex/_generated/dataModel";
import type {
  AutomationHealth as Health,
  FailedEmail,
  WorkflowError,
} from "@/convex/automationAdmin";
import { EmptyState, TableSkeleton } from "@/components/admin/TableStates";
import { TimeAgo } from "@/components/TimeAgo";
import { Button } from "@/components/ui/button";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { messageFrom } from "@/lib/error-message";
import { AGO_REFRESH_MS, formatAgo } from "@/lib/time-ago";
import { useNow } from "@/lib/use-now";

// A button for a call to the server. While the call is out it is off and says what is going on, so
// it cannot be pressed twice.
export function BusyButton({
  busy,
  busyLabel,
  children,
  ...props
}: ComponentProps<typeof Button> & { busy: boolean; busyLabel: string }) {
  return (
    <Button type="button" {...props} disabled={busy}>
      {busy ? busyLabel : children}
    </Button>
  );
}

// Does a call to the server, then says how it went in a toast: `done` when it worked, and the
// server's own words when it refused. It always finishes, so the button can always come back.
async function withToast(
  call: () => Promise<unknown>,
  done: string,
): Promise<void> {
  try {
    await call();
    toast.success(done);
  } catch (err) {
    toast.error(messageFrom(err));
  }
}

// The server call behind a Retry button, as useMutation hands it out.
type RetryCall = (args: { outboxId: Id<"outbox"> }) => Promise<unknown>;

// Sends one email again. The server refuses an email that is no longer one to send again, for
// instance one that another admin sent a moment ago, and its words are shown.
export function runRetry(
  retry: RetryCall,
  outboxId: Id<"outbox">,
): Promise<void> {
  return withToast(() => retry({ outboxId }), "Queued again.");
}

// Asks for the overdue reminders to be sent now. The server allows an admin a few runs an hour.
// The call only starts the run; its results turn up in the lists a moment later.
export function runRemindersNow(start: () => Promise<unknown>): Promise<void> {
  return withToast(start, "Reminders started. Results show here in a minute.");
}

// A calm line above the rest, for something an admin should know: nothing is lost, it waits.
function Notice({
  icon: Icon,
  title,
  children,
}: {
  icon: LucideIcon;
  title?: string;
  children: ReactNode;
}) {
  return (
    <div className="flex items-start gap-3 rounded-xl border bg-muted/50 px-4 py-3 text-sm">
      <Icon
        aria-hidden="true"
        className="mt-0.5 size-4 shrink-0 text-muted-foreground"
      />
      <div className="flex flex-col gap-0.5">
        {title !== undefined && <p className="font-medium">{title}</p>}
        <p className="text-muted-foreground">{children}</p>
      </div>
    </div>
  );
}

type Status = keyof Health["counts"];

// The states an email can be in, in the order the tiles show them. Written for every one of them,
// so a new state cannot be added without saying how it reads here.
const COUNT_LABELS: Record<Status, string> = {
  pending: "Pending",
  delivered: "Delivered",
  failed: "Failed",
  paused: "Paused",
  skipped: "Skipped",
};

function Counts({ counts }: { counts: Health["counts"] }) {
  return (
    <dl className="grid grid-cols-2 gap-3 sm:grid-cols-5">
      {(Object.keys(COUNT_LABELS) as Status[]).map((status) => (
        <div
          key={status}
          className="flex flex-col gap-1 rounded-xl border px-4 py-3"
        >
          <dt className="text-sm text-muted-foreground">
            {COUNT_LABELS[status]}
          </dt>
          <dd className="text-2xl font-semibold tabular-nums">
            {counts[status]}
          </dd>
        </div>
      ))}
    </dl>
  );
}

function RunRemindersButton() {
  const start = useMutation(api.automationAdmin.runReminders);
  // While the server is answering the button waits.
  const [busy, setBusy] = useState(false);

  async function run() {
    if (busy) return;
    setBusy(true);
    await runRemindersNow(start);
    setBusy(false);
  }

  return (
    <BusyButton
      busy={busy}
      busyLabel="Starting..."
      variant="outline"
      onClick={() => void run()}
    >
      Run overdue reminders now
    </BusyButton>
  );
}

function Section({
  id,
  title,
  children,
}: {
  id: string;
  title: string;
  children: ReactNode;
}) {
  return (
    <section aria-labelledby={id} className="flex flex-col gap-3">
      <h2 id={id} className="text-lg font-medium">
        {title}
      </h2>
      {children}
    </section>
  );
}

// One email an admin can send again. It leaves the list by itself once it is queued again.
function FailedRow({ item, now }: { item: FailedEmail; now: number }) {
  const retry = useMutation(api.automationAdmin.retry);
  const [busy, setBusy] = useState(false);

  async function sendAgain() {
    if (busy) return;
    setBusy(true);
    await runRetry(retry, item.outboxId);
    setBusy(false);
  }

  return (
    <TableRow>
      <TableCell className="align-top">
        <TimeAgo at={item.at} now={now} />
      </TableCell>
      <TableCell className="align-top font-medium whitespace-normal">
        {item.label}
      </TableCell>
      <TableCell className="align-top whitespace-normal wrap-anywhere">
        {item.toolName}
      </TableCell>
      <TableCell className="align-top tabular-nums">{item.attempts}</TableCell>
      <TableCell className="align-top whitespace-pre-line wrap-anywhere">
        {item.lastError}
      </TableCell>
      <TableCell className="text-right align-top">
        {/* Several rows have the same button, so a screen reader is told which one this is. The
            name starts with the words printed on the button. */}
        <BusyButton
          busy={busy}
          busyLabel="Retrying..."
          variant="outline"
          size="sm"
          aria-label={`${busy ? "Retrying" : "Retry"} ${item.label} for ${item.toolName}`}
          onClick={() => void sendAgain()}
        >
          Retry
        </BusyButton>
      </TableCell>
    </TableRow>
  );
}

// The node of the n8n workflow a run failed in. A run can fail outside any node, and then there is
// none: a dash for the eyes, and the words for a screen reader.
function NodeName({ node }: { node: string | undefined }) {
  if (!node) {
    return (
      <>
        <span aria-hidden="true" className="text-muted-foreground">
          -
        </span>
        <span className="sr-only">No node</span>
      </>
    );
  }
  return node;
}

function ErrorRow({ run, now }: { run: WorkflowError; now: number }) {
  return (
    <TableRow>
      <TableCell className="align-top font-medium whitespace-normal wrap-anywhere">
        {run.workflow}
      </TableCell>
      <TableCell className="align-top whitespace-normal wrap-anywhere">
        <NodeName node={run.node} />
      </TableCell>
      <TableCell className="align-top whitespace-pre-line wrap-anywhere">
        {run.message}
      </TableCell>
      <TableCell className="align-top">
        <TimeAgo at={run.at} now={now} />
      </TableCell>
    </TableRow>
  );
}

function Overview({ health, now }: { health: Health; now: number }) {
  return (
    <>
      <Counts counts={health.counts} />

      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
        <div className="flex flex-col gap-1 text-sm text-muted-foreground">
          <p>
            Emails today{" "}
            <span className="font-medium text-foreground tabular-nums">
              {health.emailsToday} of {health.emailCap}
            </span>
          </p>
          <p>
            Last reminder run{" "}
            <span className="font-medium text-foreground">
              {health.lastReminderAt === null
                ? "never"
                : formatAgo(health.lastReminderAt, now)}
            </span>
          </p>
        </div>
        <RunRemindersButton />
      </div>

      {/* This list is not the Failed count above in another form: it also holds the emails the
          day's limit turned away and the ones n8n could not send, and only the newest are listed.
          So the two are never added together or compared. */}
      <Section id="automation-failed" title="Failed notifications">
        {health.failed.length === 0 ? (
          <EmptyState>No failed notifications.</EmptyState>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>When</TableHead>
                <TableHead>Email</TableHead>
                <TableHead>Tool</TableHead>
                <TableHead>Tries</TableHead>
                <TableHead>Problem</TableHead>
                <TableHead>
                  <span className="sr-only">Actions</span>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {health.failed.map((item) => (
                <FailedRow key={item.outboxId} item={item} now={now} />
              ))}
            </TableBody>
          </Table>
        )}
      </Section>

      <Section id="automation-errors" title="Recent automation errors">
        {health.errors.length === 0 ? (
          <EmptyState>No errors reported.</EmptyState>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Workflow</TableHead>
                <TableHead>Node</TableHead>
                <TableHead>Message</TableHead>
                <TableHead>When</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {health.errors.map((run) => (
                <ErrorRow key={run.id} run={run} now={now} />
              ))}
            </TableBody>
          </Table>
        )}
      </Section>
    </>
  );
}

// How the notification emails are going: whether the automation is on, how many emails are in
// each state, how many went out today, when the overdue reminders last ran, the emails that
// could not be sent with a button to send each again, and the recent failed runs of the n8n
// workflows. An admin can also run the reminders on request.
export function AutomationHealth() {
  const health = useQuery(api.automationAdmin.health);
  const now = useNow(AGO_REFRESH_MS);

  return (
    <div className="flex flex-col gap-6">
      {/* A screen reader says what is added to a live region, but only if the region was already on
          the page. So it is here from the first moment, while the tab is still loading, and the
          notices are put into it. It holds the intro line too, so it is never empty. */}
      <div aria-live="polite" className="flex flex-col gap-3">
        <p className="text-sm text-muted-foreground">
          How the notification emails are going. A failed email can be sent
          again, and the overdue reminders can be run on request.
        </p>
        {health?.paused && (
          <Notice icon={PauseIcon} title="Automation paused">
            Notifications are held and go out when they&apos;re switched back
            on.
          </Notice>
        )}
        {health !== undefined && !health.configured && (
          <Notice icon={InfoIcon}>
            Automation isn&apos;t set up here yet. Notifications wait until it
            is.
          </Notice>
        )}
      </div>

      {health === undefined ? (
        <TableSkeleton label="Loading automation status" />
      ) : (
        <Overview health={health} now={now} />
      )}
    </div>
  );
}
