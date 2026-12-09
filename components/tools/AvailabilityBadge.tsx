import type { Availability } from "@/convex/lib/availability";
import { Badge } from "@/components/ui/badge";
import { availabilityLabel } from "@/lib/date-only";

// Whether a tool can be borrowed now. The words carry the meaning; the style only stresses the
// two states that need a look: free to borrow, and a loan that is past its last day.
export function AvailabilityBadge({
  availability,
}: {
  availability: Availability;
}) {
  const overdue = availability.kind === "on_loan" && availability.overdue;
  const variant =
    availability.kind === "available"
      ? "default"
      : overdue
        ? "destructive"
        : "outline";
  return <Badge variant={variant}>{availabilityLabel(availability)}</Badge>;
}
