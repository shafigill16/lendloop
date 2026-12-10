"use client";

import { useId, useState, type FormEvent } from "react";
import Link from "next/link";
import { useMutation, useQuery } from "convex/react";
import { Trash2Icon } from "lucide-react";
import { toast } from "sonner";
import { api } from "@/convex/_generated/api";
import type { Id } from "@/convex/_generated/dataModel";
import type { AdminTool } from "@/convex/admin";
import { CATEGORY_LABELS, LIMITS } from "@/convex/lib/constants";
import { SwitchButton } from "@/components/admin/SwitchButton";
import { EmptyState, TableSkeleton } from "@/components/admin/TableStates";
import { AvailabilityBadge } from "@/components/tools/AvailabilityBadge";
import { TrustedLenderBadge } from "@/components/tools/TrustedLenderBadge";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { formatDateTime } from "@/lib/date-only";
import { messageFrom } from "@/lib/error-message";
import { cn } from "@/lib/utils";

// What the dialog says when the reason is not one the server would take. The server's own
// message for the same case reads the same.
const REASON_RULE = `The reason must be ${LIMITS.reasonMin} to ${LIMITS.reasonMax} characters.`;

// The reason as the server will read it: trimmed, and within the limits. null when it would be
// refused. The server checks it again, so a call that skips this form gets the same answer.
export function cleanReason(reason: string): string | null {
  const text = reason.trim();
  return text.length >= LIMITS.reasonMin && text.length <= LIMITS.reasonMax
    ? text
    : null;
}

// The server call behind the dialog, as useMutation hands it out.
type RemoveCall = (args: {
  toolId: Id<"tools">;
  reason: string;
}) => Promise<unknown>;

// Takes the listing down with the reason. Gives back null when it worked, or the words to show
// when it did not: the rule above for a reason that is missing or too long (nothing is sent),
// or the server's own words when it refuses, for instance a listing someone else just took down.
// It always finishes, so the form can always put its button back.
export async function submitRemoval(
  remove: RemoveCall,
  toolId: Id<"tools">,
  reason: string,
): Promise<string | null> {
  const text = cleanReason(reason);
  if (text === null) return REASON_RULE;
  try {
    await remove({ toolId, reason: text });
    return null;
  } catch (err) {
    return messageFrom(err);
  }
}

// The reason form for taking a listing down. The button stays off until there is a reason the
// server would accept. A refusal from the server is shown in the form: a toast would sit behind
// the dialog.
export function RemoveListingForm({
  toolId,
  onDone,
  onCancel,
}: {
  toolId: Id<"tools">;
  onDone: () => void;
  onCancel: () => void;
}) {
  const remove = useMutation(api.admin.removeListing);
  const [reason, setReason] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fieldId = useId();
  const hintId = `${fieldId}-hint`;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving) return;
    setSaving(true);
    setError(null);
    const problem = await submitRemoval(remove, toolId, reason);
    if (problem === null) {
      toast.success("Listing removed.");
      onDone();
    } else {
      setError(problem);
      setSaving(false);
    }
  }

  const atLimit = reason.length >= LIMITS.reasonMax;

  return (
    <form onSubmit={submit} className="grid gap-4">
      <div className="grid gap-1.5">
        <Label htmlFor={fieldId}>Reason</Label>
        <Textarea
          id={fieldId}
          value={reason}
          onChange={(event) => setReason(event.target.value)}
          maxLength={LIMITS.reasonMax}
          rows={3}
          required
          aria-describedby={hintId}
        />
        <div className="flex justify-between gap-3 text-xs text-muted-foreground">
          <p id={hintId}>
            {LIMITS.reasonMin} to {LIMITS.reasonMax} characters. It goes in the
            audit log and is sent to the listing&apos;s owner in an email.
          </p>
          <p
            aria-hidden="true"
            className={cn("tabular-nums", atLimit && "text-destructive")}
          >
            {reason.length}/{LIMITS.reasonMax}
          </p>
        </div>
      </div>

      {error !== null && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}

      <DialogFooter>
        <Button type="button" variant="outline" onClick={onCancel}>
          Cancel
        </Button>
        <Button
          type="submit"
          variant="destructive"
          disabled={cleanReason(reason) === null || saving}
        >
          {saving ? "Removing..." : "Remove listing"}
        </Button>
      </DialogFooter>
    </form>
  );
}

// What the dialog says before a listing is taken down. The reason the admin writes is not for the
// audit log alone: the email that tells the owner their listing is down carries it, as it was
// written. So that is said here, with what else happens. It is the words of the dialog as a function
// of its own so that they can be held to what the server does.
export function removalNotice(toolName: string, ownerName: string): string {
  return (
    `${toolName} will come down for everyone, ${ownerName} included. ` +
    `${ownerName} is emailed about it, with the reason you give. ` +
    "Requests still waiting on it are called off, and the people who asked are told. " +
    "A loan that is already out stays as it is, so it can still be marked returned. " +
    "This can't be undone."
  );
}

// The Remove button for one row, and the dialog it opens. The form is only mounted while the
// dialog is open, so it starts empty every time.
function RemoveButton({ tool }: { tool: AdminTool }) {
  const [open, setOpen] = useState(false);
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button variant="outline" size="sm" aria-label={`Remove ${tool.name}`}>
          <Trash2Icon data-icon="inline-start" aria-hidden="true" />
          Remove
        </Button>
      </DialogTrigger>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Remove this listing?</DialogTitle>
          <DialogDescription className="wrap-anywhere">
            {removalNotice(tool.name, tool.ownerName)}
          </DialogDescription>
        </DialogHeader>
        <RemoveListingForm
          toolId={tool._id}
          onDone={() => setOpen(false)}
          onCancel={() => setOpen(false)}
        />
      </DialogContent>
    </Dialog>
  );
}

// Whether a listing is up is read from removedAt. A removed listing's availability still says
// "available" when nothing is out on it, so it cannot be used for this.
function ListingState({ tool }: { tool: AdminTool }) {
  if (tool.removedAt === undefined) {
    return <AvailabilityBadge availability={tool.availability} />;
  }
  return (
    <div className="flex flex-col items-start gap-1">
      <Badge variant="outline">Removed</Badge>
      <span className="text-xs text-muted-foreground">
        {formatDateTime(tool.removedAt)}
      </span>
      {tool.removedReason !== undefined && (
        <span className="text-xs wrap-anywhere whitespace-pre-line">
          Reason: {tool.removedReason}
        </span>
      )}
    </div>
  );
}

function ListingRow({ tool }: { tool: AdminTool }) {
  const removed = tool.removedAt !== undefined;
  return (
    <TableRow>
      <TableCell className="whitespace-normal">
        <div className="flex flex-col gap-1">
          <span
            className={cn(
              "font-medium wrap-anywhere",
              removed && "text-muted-foreground",
            )}
          >
            {removed ? (
              tool.name
            ) : (
              <Link
                href={`/tools/${tool._id}`}
                className="rounded-sm underline-offset-3 outline-none hover:underline focus-visible:ring-3 focus-visible:ring-ring/50"
              >
                {tool.name}
              </Link>
            )}
          </span>
          <span className="text-xs text-muted-foreground">
            {CATEGORY_LABELS[tool.category]}
          </span>
        </div>
      </TableCell>
      <TableCell className="whitespace-normal">
        <span className="flex flex-wrap items-center gap-1.5">
          <span className="font-medium wrap-anywhere">{tool.ownerName}</span>
          {tool.ownerTrusted && <TrustedLenderBadge />}
        </span>
      </TableCell>
      <TableCell className="whitespace-normal">
        <ListingState tool={tool} />
      </TableCell>
      <TableCell className="text-right">
        {!removed && <RemoveButton tool={tool} />}
      </TableCell>
    </TableRow>
  );
}

// Every listing, with the owner's whole name. Removed ones are hidden until asked for. Taking a
// listing down asks for a reason, which the server keeps in the audit log and sends to the listing's
// owner in an email.
export function AdminListings() {
  const [showRemoved, setShowRemoved] = useState(false);
  const tools = useQuery(api.admin.tools, { includeRemoved: showRemoved });
  const toggleId = useId();

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <p className="text-sm text-muted-foreground">
          Every listing on the board, newest first.
        </p>
        <div className="flex items-center gap-2">
          <SwitchButton
            id={toggleId}
            checked={showRemoved}
            onCheckedChange={setShowRemoved}
          />
          <Label htmlFor={toggleId}>Show removed</Label>
        </div>
      </div>

      {tools === undefined ? (
        <TableSkeleton label="Loading listings" />
      ) : tools.length === 0 ? (
        <EmptyState>
          {showRemoved ? "No listings yet." : "No listings are up right now."}
        </EmptyState>
      ) : (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Listing</TableHead>
              <TableHead>Owner</TableHead>
              <TableHead>State</TableHead>
              <TableHead>
                <span className="sr-only">Actions</span>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {tools.map((tool) => (
              <ListingRow key={tool._id} tool={tool} />
            ))}
          </TableBody>
        </Table>
      )}
    </div>
  );
}
