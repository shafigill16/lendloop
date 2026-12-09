"use client";

import { useId, useState } from "react";
import Link from "next/link";
import { useQuery } from "convex/react";
import { api } from "@/convex/_generated/api";
import { LOAN_STATUSES, type LoanStatus } from "@/convex/lib/constants";
import { EmptyState, TableSkeleton } from "@/components/admin/TableStates";
import {
  LOAN_STATUS_LABELS,
  LoanStatusBadge,
} from "@/components/loans/LoanStatusBadge";
import { Badge } from "@/components/ui/badge";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { formatDateRange } from "@/lib/date-only";

// The select's value for "no status chosen".
const ALL = "all";

// Every loan of every member, newest first, with a filter on where it stands. Each tool's name
// opens the loan's own page. Members appear by first name, as they do to each other.
export function AdminLoans() {
  const [status, setStatus] = useState<LoanStatus | undefined>(undefined);
  const loans = useQuery(
    api.admin.loans,
    status === undefined ? {} : { status },
  );
  const filterId = useId();

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-end justify-between gap-x-4 gap-y-2">
        <div className="flex flex-col gap-1.5">
          <Label htmlFor={filterId}>Status</Label>
          <Select
            value={status ?? ALL}
            onValueChange={(value) =>
              setStatus(LOAN_STATUSES.find((s) => s === value))
            }
          >
            <SelectTrigger id={filterId} className="w-full sm:w-52">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL}>All statuses</SelectItem>
              {LOAN_STATUSES.map((s) => (
                <SelectItem key={s} value={s}>
                  {LOAN_STATUS_LABELS[s]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        {/* Always on the page, so a screen reader hears the count change when the filter does. */}
        <p aria-live="polite" className="text-sm text-muted-foreground">
          {loans !== undefined &&
            `${loans.length} ${loans.length === 1 ? "loan" : "loans"}`}
        </p>
      </div>

      {loans === undefined ? (
        <TableSkeleton label="Loading loans" />
      ) : loans.length === 0 ? (
        <EmptyState>
          {status === undefined
            ? "There are no loans yet."
            : `No ${LOAN_STATUS_LABELS[status].toLowerCase()} loans.`}
        </EmptyState>
      ) : (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Tool</TableHead>
              <TableHead>Lender</TableHead>
              <TableHead>Borrower</TableHead>
              <TableHead>Dates</TableHead>
              <TableHead>Status</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {loans.map((loan) => (
              <TableRow key={loan._id}>
                <TableCell className="whitespace-normal">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <Link
                      href={`/loans/${loan._id}`}
                      className="rounded-sm font-medium wrap-anywhere underline-offset-3 outline-none hover:underline focus-visible:ring-3 focus-visible:ring-ring/50"
                    >
                      {loan.toolName}
                    </Link>
                    {loan.toolRemoved && (
                      <Badge variant="outline">Removed listing</Badge>
                    )}
                  </div>
                </TableCell>
                <TableCell className="whitespace-normal wrap-anywhere">
                  {loan.ownerFirstName}
                </TableCell>
                <TableCell className="whitespace-normal wrap-anywhere">
                  {loan.borrowerFirstName}
                </TableCell>
                <TableCell>
                  {formatDateRange(loan.startDate, loan.endDate)}
                </TableCell>
                <TableCell>
                  <LoanStatusBadge status={loan.status} overdue={loan.overdue} />
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </div>
  );
}
