// The LendLoop mark (two arrows chasing each other in a loop) and the name beside it. The mark is
// decoration: the name next to it, or the accessible name the caller gives the link, says what it is.
// The shapes are the same as public/logo.svg and app/icon.svg; a test keeps those two identical.
export function LogoMark({ className }: { className?: string }) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 64 64"
      aria-hidden="true"
      focusable="false"
      className={className}
    >
      <rect width="64" height="64" rx="14" fill="#0f172a" />
      <g transform="translate(-60 -40)">
        <path
          d="M 75.1 65.8 A 18 18 0 0 1 108.9 65.8"
          fill="none"
          stroke="#ffffff"
          strokeWidth="4"
          strokeLinecap="round"
        />
        <polygon points="110.6,70.5 113.6,64.1 104.2,67.5" fill="#5eead4" />
        <path
          d="M 108.9 78.2 A 18 18 0 0 1 75.1 78.2"
          fill="none"
          stroke="#ffffff"
          strokeWidth="4"
          strokeLinecap="round"
        />
        <polygon points="73.4,73.5 70.4,79.9 79.8,76.5" fill="#5eead4" />
      </g>
    </svg>
  );
}

export function Logo() {
  return (
    <span className="inline-flex items-center gap-2">
      <LogoMark className="size-7 shrink-0" />
      <span className="text-lg font-medium tracking-tight">LendLoop</span>
    </span>
  );
}
