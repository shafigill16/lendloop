import type { ComponentProps } from "react";
import type { LoanStatus } from "@/convex/lib/constants";
import { Badge } from "@/components/ui/badge";

// Also read by the admin loans filter, so a status has one name everywhere.
export const LOAN_STATUS_LABELS: Record<LoanStatus, string> = {
  requested: "Requested",
  approved: "Approved",
  declined: "Declined",
  cancelled: "Cancelled",
  returned: "Returned",
};

// The words carry the meaning; the style only separates a request still waiting for an answer
// and a loan that is out from the ones that are over.
const VARIANTS: Record<LoanStatus, ComponentProps<typeof Badge>["variant"]> = {
  requested: "secondary",
  approved: "default",
  declined: "outline",
  cancelled: "outline",
  returned: "outline",
};

// Where a loan stands, with "Overdue" beside it when it is out past its last day.
export function LoanStatusBadge({
  status,
  overdue = false,
}: {
  status: LoanStatus;
  overdue?: boolean;
}) {
  return (
    <span className="inline-flex flex-wrap items-center gap-1.5">
      <Badge variant={VARIANTS[status]}>{LOAN_STATUS_LABELS[status]}</Badge>
      {overdue && <Badge variant="destructive">Overdue</Badge>}
    </span>
  );
}
