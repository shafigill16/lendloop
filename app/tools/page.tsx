"use client";

import { Suspense } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useQuery } from "convex/react";
import { api } from "@/convex/_generated/api";
import { CATEGORY_LABELS } from "@/convex/lib/constants";
import { MemberGate } from "@/components/MemberGate";
import {
  CategoryFilter,
  parseCategory,
} from "@/components/tools/CategoryFilter";
import { ToolCard } from "@/components/tools/ToolCard";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";

function ToolGridSkeleton() {
  return (
    <div aria-busy="true">
      <p className="sr-only">Loading tools</p>
      <div
        aria-hidden="true"
        className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3"
      >
        {Array.from({ length: 6 }, (_, i) => (
          <Skeleton key={i} className="h-44 rounded-xl" />
        ))}
      </div>
    </div>
  );
}

// The filter and the grid. The category comes from the address; anything that is not one of the
// seven reads as "All".
function ToolBrowser() {
  const category = parseCategory(useSearchParams().get("category"));
  const tools = useQuery(api.tools.list, category === undefined ? {} : { category });

  return (
    <>
      <div className="flex flex-wrap items-end justify-between gap-x-4 gap-y-2">
        <CategoryFilter value={category} />
        {/* Always on the page, so a screen reader hears the count change when the filter does. */}
        <p aria-live="polite" className="text-sm text-muted-foreground">
          {tools !== undefined &&
            `${tools.length} ${tools.length === 1 ? "tool" : "tools"}`}
        </p>
      </div>

      {tools === undefined ? (
        <ToolGridSkeleton />
      ) : tools.length === 0 ? (
        <div className="flex flex-col items-start gap-4 rounded-xl border border-dashed px-4 py-10">
          <p className="text-sm text-muted-foreground">
            {category === undefined
              ? "No tools have been listed yet."
              : `Nothing is listed under ${CATEGORY_LABELS[category]} yet.`}
          </p>
          <div className="flex flex-wrap gap-2">
            {category !== undefined && (
              <Button asChild variant="outline">
                <Link href="/tools">Show all tools</Link>
              </Button>
            )}
            <Button asChild>
              <Link href="/me/listings">List a tool</Link>
            </Button>
          </div>
        </div>
      ) : (
        <ul role="list" className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {tools.map((tool) => (
            <li key={tool._id}>
              <ToolCard tool={tool} />
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

export default function ToolsPage() {
  return (
    <main className="mx-auto flex w-full max-w-5xl flex-1 flex-col gap-6 px-4 py-8 sm:py-10">
      <h1 className="text-2xl font-semibold tracking-tight">Tools</h1>
      <MemberGate
        fallback={<ToolGridSkeleton />}
        signedOut="Sign in to see the tools your neighbours are lending."
      >
        {/* useSearchParams needs a Suspense boundary around it, so the rest of the page can be
            built ahead of time. */}
        <Suspense fallback={<ToolGridSkeleton />}>
          <ToolBrowser />
        </Suspense>
      </MemberGate>
    </main>
  );
}
