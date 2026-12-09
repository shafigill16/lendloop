"use client";

import { useState } from "react";
import Link from "next/link";
import { useMutation, useQuery } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import { PencilIcon, PlusIcon, Trash2Icon } from "lucide-react";
import { toast } from "sonner";
import { api } from "@/convex/_generated/api";
import { CATEGORY_LABELS } from "@/convex/lib/constants";
import { MemberGate } from "@/components/MemberGate";
import { AvailabilityBadge } from "@/components/tools/AvailabilityBadge";
import { ToolFormDialog } from "@/components/tools/ToolForm";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { messageFrom } from "@/lib/error-message";

type Listing = FunctionReturnType<typeof api.tools.mine>[number];

function ListingsSkeleton() {
  return (
    <div aria-busy="true">
      <p className="sr-only">Loading your listings</p>
      <div aria-hidden="true" className="flex flex-col gap-3">
        <Skeleton className="h-24 rounded-xl" />
        <Skeleton className="h-24 rounded-xl" />
        <Skeleton className="h-24 rounded-xl" />
      </div>
    </div>
  );
}

// How many requests are waiting on the listing for an answer. The ones to answer are on the
// Incoming page.
function PendingRequests({ count }: { count: number }) {
  if (count === 0) {
    return (
      <span className="text-sm text-muted-foreground">No pending requests</span>
    );
  }
  return (
    <Link
      href="/me/incoming"
      className="rounded-sm text-sm font-medium underline underline-offset-3 outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
    >
      {count} pending {count === 1 ? "request" : "requests"}
    </Link>
  );
}

// What else removing a listing does: it calls off the requests still waiting on it.
function removalWarning(pending: number): string {
  if (pending === 0) return "";
  const which =
    pending === 1 ? "The request" : `The ${pending} requests`;
  return `${which} waiting on it will be called off, and the people who asked will be told. `;
}

function ListingRow({
  tool,
  onEdit,
}: {
  tool: Listing;
  onEdit: (tool: Listing) => void;
}) {
  const remove = useMutation(api.tools.remove);
  const [removing, setRemoving] = useState(false);

  // The server refuses while an approved loan is still out, and says so in plain words.
  async function removeListing() {
    setRemoving(true);
    try {
      await remove({ toolId: tool._id });
      toast.success("Listing removed.");
    } catch (err) {
      toast.error(messageFrom(err));
    } finally {
      setRemoving(false);
    }
  }

  return (
    <Card>
      <CardContent className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex min-w-0 flex-col gap-2">
          <p className="font-medium wrap-anywhere">
            <Link
              href={`/tools/${tool._id}`}
              className="rounded-sm underline-offset-3 outline-none hover:underline focus-visible:ring-3 focus-visible:ring-ring/50"
            >
              {tool.name}
            </Link>
          </p>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
            <Badge variant="secondary">{CATEGORY_LABELS[tool.category]}</Badge>
            <AvailabilityBadge availability={tool.availability} />
            <PendingRequests count={tool.pendingCount} />
          </div>
        </div>
        <div className="flex shrink-0 gap-2">
          <Button
            variant="outline"
            size="sm"
            onClick={() => onEdit(tool)}
            aria-label={`Edit ${tool.name}`}
          >
            <PencilIcon data-icon="inline-start" aria-hidden="true" />
            Edit
          </Button>
          <AlertDialog>
            <AlertDialogTrigger asChild>
              <Button
                variant="outline"
                size="sm"
                disabled={removing}
                aria-label={`Remove ${tool.name}`}
              >
                <Trash2Icon data-icon="inline-start" aria-hidden="true" />
                Remove
              </Button>
            </AlertDialogTrigger>
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>Remove this listing?</AlertDialogTitle>
                <AlertDialogDescription className="wrap-anywhere">
                  {tool.name} will come down from the board.{" "}
                  {removalWarning(tool.pendingCount)}This can&apos;t be undone.
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>Keep it</AlertDialogCancel>
                <AlertDialogAction
                  variant="destructive"
                  onClick={() => void removeListing()}
                >
                  Remove listing
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        </div>
      </CardContent>
    </Card>
  );
}

function Listings() {
  const tools = useQuery(api.tools.mine);
  const [open, setOpen] = useState(false);
  // Kept when the dialog closes, so its title does not change while it fades out.
  const [editing, setEditing] = useState<Listing | undefined>(undefined);

  function openForm(tool?: Listing) {
    setEditing(tool);
    setOpen(true);
  }

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-muted-foreground">
          The tools you have listed for your neighbours.
        </p>
        <Button onClick={() => openForm()}>
          <PlusIcon data-icon="inline-start" aria-hidden="true" />
          New listing
        </Button>
      </div>

      {tools === undefined ? (
        <ListingsSkeleton />
      ) : tools.length === 0 ? (
        <div className="flex flex-col items-start gap-4 rounded-xl border border-dashed px-4 py-10">
          <p className="text-sm text-muted-foreground">
            You haven&apos;t listed any tools yet.
          </p>
          <Button variant="outline" onClick={() => openForm()}>
            List your first tool
          </Button>
        </div>
      ) : (
        <ul role="list" className="flex flex-col gap-3">
          {tools.map((tool) => (
            <li key={tool._id}>
              <ListingRow tool={tool} onEdit={openForm} />
            </li>
          ))}
        </ul>
      )}

      <ToolFormDialog open={open} onOpenChange={setOpen} tool={editing} />
    </>
  );
}

export default function ListingsPage() {
  return (
    <main className="mx-auto flex w-full max-w-5xl flex-1 flex-col gap-6 px-4 py-8 sm:py-10">
      <h1 className="text-2xl font-semibold tracking-tight">My listings</h1>
      <MemberGate
        fallback={<ListingsSkeleton />}
        signedOut="Sign in to list your tools and see who wants to borrow them."
      >
        <Listings />
      </MemberGate>
    </main>
  );
}
