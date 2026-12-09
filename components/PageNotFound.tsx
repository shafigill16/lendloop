import Link from "next/link";
import { Button } from "@/components/ui/button";

// What a page that is not there shows. The admin page uses it too, for anyone who is not an
// admin, so it says nothing about why the page is missing.
export function PageNotFound() {
  return (
    <div className="flex flex-col items-start gap-4 rounded-xl border border-dashed px-4 py-10">
      <h1 className="text-lg font-medium">Page not found</h1>
      <Button asChild variant="outline">
        <Link href="/">Go to the home page</Link>
      </Button>
    </div>
  );
}
