import type { ReactNode } from "react";
import { Skeleton } from "@/components/ui/skeleton";

// What an admin tab shows until its data has arrived: grey bars where the rows will be, and the
// words for a screen reader.
export function TableSkeleton({ label }: { label: string }) {
  return (
    <div aria-busy="true">
      <p className="sr-only">{label}</p>
      <div aria-hidden="true" className="flex flex-col gap-2">
        <Skeleton className="h-9 w-full" />
        <Skeleton className="h-12 w-full" />
        <Skeleton className="h-12 w-full" />
        <Skeleton className="h-12 w-full" />
      </div>
    </div>
  );
}

// What a tab shows when there is nothing to list.
export function EmptyState({ children }: { children: ReactNode }) {
  return (
    <div className="rounded-xl border border-dashed px-4 py-10">
      <p className="text-sm text-muted-foreground">{children}</p>
    </div>
  );
}
