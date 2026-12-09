import Link from "next/link";
import type { LoanView } from "@/convex/loans";
import { LoanActions } from "@/components/loans/LoanActions";
import { LoanStatusBadge } from "@/components/loans/LoanStatusBadge";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import { formatDateRange } from "@/lib/date-only";

// One loan in a list: the tool, the days, the other person's first name, where it stands, and
// the buttons this viewer may press. The whole card is the link to the loan's page: the tool's
// name is the link, and its ::after stretches over the card, with the buttons raised above it.
// The other person is the lender for a borrower and the borrower for a lender, by first name only.
export function LoanRow({ loan }: { loan: LoanView }) {
  const other = loan.isOwner
    ? { role: "Borrower", name: loan.borrowerFirstName }
    : { role: "Lender", name: loan.ownerFirstName };

  return (
    <Card className="relative has-[a:focus-visible]:ring-3 has-[a:focus-visible]:ring-ring/50">
      <CardContent className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex min-w-0 flex-col gap-2">
          {/* wrap-anywhere, not wrap-break-word: only it lets a long unbroken name shrink the card */}
          <p className="font-medium wrap-anywhere">
            <Link
              href={`/loans/${loan._id}`}
              className="outline-none after:absolute after:inset-0"
            >
              {loan.toolName}
            </Link>
          </p>
          <p className="text-sm text-muted-foreground">
            {formatDateRange(loan.startDate, loan.endDate)}
          </p>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
            <LoanStatusBadge status={loan.status} overdue={loan.overdue} />
            {loan.toolRemoved && <Badge variant="outline">Removed listing</Badge>}
            <p className="flex flex-wrap items-center gap-1.5 text-sm">
              <span className="text-muted-foreground">{other.role}</span>
              <span className="font-medium wrap-anywhere">{other.name}</span>
            </p>
          </div>
        </div>
        <LoanActions loan={loan} />
      </CardContent>
    </Card>
  );
}
