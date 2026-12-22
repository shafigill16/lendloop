import Link from "next/link";
import { DOCS_FOLDER_URL, REPO_URL } from "@/components/home/links";

const LINK_CLASS =
  "rounded-md underline-offset-4 outline-none hover:underline focus-visible:ring-3 focus-visible:ring-ring/50";

// At the foot of every page, from the root layout. The privacy page is public, so the link is
// there whether or not anyone is signed in, and so are the links to the source and its docs.
export function Footer() {
  return (
    <footer className="mt-auto border-t">
      <div className="mx-auto flex w-full max-w-5xl flex-wrap items-center gap-x-4 gap-y-1 px-4 py-3 text-sm text-muted-foreground">
        <Link href="/privacy" className={LINK_CLASS}>
          Privacy
        </Link>
        <a
          href={REPO_URL}
          target="_blank"
          rel="noopener noreferrer"
          className={LINK_CLASS}
        >
          Source
        </a>
        <a
          href={DOCS_FOLDER_URL}
          target="_blank"
          rel="noopener noreferrer"
          className={LINK_CLASS}
        >
          Docs
        </a>
      </div>
    </footer>
  );
}
