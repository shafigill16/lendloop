import { formatAgo } from "@/lib/time-ago";

// A moment as "2 minutes ago". `now` is the clock of the page the time is on, so every time on
// the page is worked out against the same moment. The exact moment is in the markup, for software.
export function TimeAgo({
  at,
  now,
  className,
}: {
  at: number;
  now: number;
  className?: string;
}) {
  return (
    <time dateTime={new Date(at).toISOString()} className={className}>
      {formatAgo(at, now)}
    </time>
  );
}
