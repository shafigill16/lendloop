"use client";

import { useState, type FormEvent } from "react";
import { useMutation } from "convex/react";
import type { DateRange } from "react-day-picker";
import { toast } from "sonner";
import { api } from "@/convex/_generated/api";
import type { Id } from "@/convex/_generated/dataModel";
import { LIMITS } from "@/convex/lib/constants";
import { daysInclusive } from "@/convex/lib/dates";
import { Button } from "@/components/ui/button";
import { Calendar } from "@/components/ui/calendar";
import { messageFrom } from "@/lib/error-message";
import {
  firstRequestDay,
  formatDateOnly,
  fromDateOnly,
  isDayDisabled,
  requestedDays,
  toDateOnly,
} from "@/lib/date-only";

// "21 Dec 2026 (1 day)" or "21 Dec 2026 to 24 Dec 2026 (4 days)".
function describeDays(startDate: string, endDate: string): string {
  const count = daysInclusive(startDate, endDate);
  const unit = count === 1 ? "day" : "days";
  const when =
    startDate === endDate
      ? formatDateOnly(startDate)
      : `${formatDateOnly(startDate)} to ${formatDateOnly(endDate)}`;
  return `${when} (${count} ${unit})`;
}

// Asks the owner to lend the tool for a range of days. Pick the first day, then the last; a
// first day on its own asks for just that day. The owner decides, and nothing is held until they
// approve, so this only sends the request.
export function RequestForm({
  toolId,
  ownerFirstName,
}: {
  toolId: Id<"tools">;
  ownerFirstName: string;
}) {
  const request = useMutation(api.loans.request);
  // Fixed when the form appears. A page left open past midnight is still checked by the server.
  const [firstDay] = useState(() => firstRequestDay(new Date()));
  const [range, setRange] = useState<DateRange | undefined>(undefined);
  const [sending, setSending] = useState(false);

  const days = requestedDays(range);
  // A first day is picked and the last is not yet: only days within the limit stay on.
  const picked =
    range?.from !== undefined && range.to === undefined
      ? toDateOnly(range.from)
      : null;

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (days === null || sending) return;
    setSending(true);
    try {
      await request({ toolId, ...days });
      toast.success(`Request sent to ${ownerFirstName}.`, {
        description: "You can follow it under My requests.",
      });
      setRange(undefined);
    } catch (err) {
      toast.error(messageFrom(err));
    } finally {
      setSending(false);
    }
  }

  return (
    <form onSubmit={send} className="flex flex-col gap-4">
      <Calendar
        mode="range"
        resetOnSelect
        selected={range}
        onSelect={setRange}
        disabled={(day) => isDayDisabled(day, firstDay, picked)}
        defaultMonth={fromDateOnly(firstDay)}
        className="mx-auto"
      />
      <p role="status" className="text-sm">
        {days === null ? (
          "Pick the first day you need it."
        ) : (
          <>
            <span className="font-medium">
              {describeDays(days.startDate, days.endDate)}
            </span>
            {picked !== null && (
              <span className="text-muted-foreground">
                {" "}
                Pick a last day if you need it longer.
              </span>
            )}
          </>
        )}
      </p>
      <Button type="submit" disabled={days === null || sending}>
        {sending ? "Sending..." : "Send request"}
      </Button>
      <p className="text-xs text-muted-foreground">
        A loan can last up to {LIMITS.loanMaxDays} days. {ownerFirstName} decides:
        nothing is booked until they approve.
      </p>
    </form>
  );
}
