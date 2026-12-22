"use client";

import { useMemo } from "react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useQueries } from "convex/react";
import { ArrowLeftIcon } from "lucide-react";
import { api } from "@/convex/_generated/api";
import type { Id } from "@/convex/_generated/dataModel";
import { CATEGORY_LABELS, CONDITION_LABELS } from "@/convex/lib/constants";
import type { ToolSummary } from "@/convex/tools";
import { RequestForm } from "@/components/loans/RequestForm";
import { MemberGate } from "@/components/MemberGate";
import { SignedOutTool } from "@/components/tools/SignedOutTool";
import { AvailabilityBadge } from "@/components/tools/AvailabilityBadge";
import { TrustedLenderBadge } from "@/components/tools/TrustedLenderBadge";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";

function DetailSkeleton() {
  return (
    <div aria-busy="true">
      <p className="sr-only">Loading tool</p>
      <div
        aria-hidden="true"
        className="grid gap-6 md:grid-cols-[minmax(0,1fr)_20rem]"
      >
        <div className="flex flex-col gap-4">
          <Skeleton className="h-9 w-2/3" />
          <Skeleton className="h-5 w-1/2" />
          <Skeleton className="h-24 w-full" />
        </div>
        <Skeleton className="h-96 rounded-xl" />
      </div>
    </div>
  );
}

// A listing that is gone, taken down, or never was. The way back is the link above the page.
function Unavailable() {
  return (
    <div className="rounded-xl border border-dashed px-4 py-10">
      <h1 className="text-lg font-medium">This listing isn&apos;t available.</h1>
    </div>
  );
}

function ToolDetails({ tool }: { tool: ToolSummary }) {
  return (
    <div className="grid items-start gap-6 md:grid-cols-[minmax(0,1fr)_20rem]">
      <section aria-labelledby="tool-name" className="flex flex-col gap-4">
        <div className="flex flex-wrap items-start gap-x-3 gap-y-2">
          <h1
            id="tool-name"
            className="text-3xl font-semibold tracking-tight wrap-anywhere"
          >
            {tool.name}
          </h1>
          {tool.isMine && <Badge className="mt-2">Yours</Badge>}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge variant="secondary">{CATEGORY_LABELS[tool.category]}</Badge>
          <Badge variant="outline">{CONDITION_LABELS[tool.condition]}</Badge>
          <AvailabilityBadge availability={tool.availability} />
        </div>
        <p className="flex flex-wrap items-center gap-1.5 text-sm">
          <span className="text-muted-foreground">Lent by</span>
          <span className="font-medium wrap-anywhere">
            {tool.ownerFirstName}
          </span>
          {tool.ownerTrusted && <TrustedLenderBadge />}
        </p>
        {tool.description === "" ? (
          <p className="text-sm text-muted-foreground">No description.</p>
        ) : (
          <p className="text-sm leading-relaxed wrap-anywhere whitespace-pre-line">
            {tool.description}
          </p>
        )}
      </section>

      {tool.isMine ? (
        <Card>
          <CardHeader>
            <CardTitle>This is your listing</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col items-start gap-3 text-sm text-muted-foreground">
            <p>You can&apos;t borrow your own tool.</p>
            <Button asChild variant="outline" size="sm">
              <Link href="/me/listings">Manage my listings</Link>
            </Button>
          </CardContent>
        </Card>
      ) : (
        <Card>
          <CardHeader>
            <CardTitle>Ask to borrow</CardTitle>
          </CardHeader>
          <CardContent>
            <RequestForm
              key={tool._id}
              toolId={tool._id}
              ownerFirstName={tool.ownerFirstName}
            />
          </CardContent>
        </Card>
      )}
    </div>
  );
}

function ToolDetail() {
  const { toolId } = useParams<{ toolId: string }>();
  // The id comes from the address, so it can be anything. The server refuses one that is not a
  // tool id, and useQuery would throw that refusal into the page. useQueries hands it back as a
  // value, so a mangled link reads the same as a listing that is gone. It must be given the
  // same object on every render, hence the memo.
  const queries = useMemo(
    () => ({
      tool: { query: api.tools.get, args: { toolId: toolId as Id<"tools"> } },
    }),
    [toolId],
  );
  const tool: ToolSummary | null | undefined | Error = useQueries(queries).tool;

  if (tool === undefined) return <DetailSkeleton />;
  if (tool === null || tool instanceof Error) return <Unavailable />;
  return <ToolDetails tool={tool} />;
}

export default function ToolPage() {
  return (
    <main className="mx-auto flex w-full max-w-5xl flex-1 flex-col gap-6 px-4 py-8 sm:py-10">
      <Button asChild variant="ghost" size="sm" className="-ml-2 self-start">
        <Link href="/tools">
          <ArrowLeftIcon data-icon="inline-start" aria-hidden="true" />
          All tools
        </Link>
      </Button>
      <MemberGate
        fallback={<DetailSkeleton />}
        signedOut={<SignedOutTool />}
      >
        <ToolDetail />
      </MemberGate>
    </main>
  );
}
