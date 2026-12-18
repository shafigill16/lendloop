import Link from "next/link";

// At the foot of every page, from the root layout. The privacy page is public, so the link is
// there whether or not anyone is signed in.
export function Footer() {
  return (
    <footer className="mt-auto border-t">
      <div className="mx-auto flex w-full max-w-5xl items-center gap-4 px-4 py-3 text-sm text-muted-foreground">
        <Link
          href="/privacy"
          className="rounded-md underline-offset-4 outline-none hover:underline focus-visible:ring-3 focus-visible:ring-ring/50"
        >
          Privacy
        </Link>
      </div>
    </footer>
  );
}
