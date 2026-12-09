import { PageNotFound } from "@/components/PageNotFound";

// Shown for an address that matches no page.
export default function NotFound() {
  return (
    <main className="mx-auto flex w-full max-w-5xl flex-1 flex-col gap-6 px-4 py-8 sm:py-10">
      <PageNotFound />
    </main>
  );
}
