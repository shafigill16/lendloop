import { HomeHero } from "@/components/home/HomeHero";
import { PublicTools } from "@/components/home/PublicTools";
import { SignedOutSections } from "@/components/home/SignedOutSections";

export default function Home() {
  return (
    <main className="mx-auto flex w-full max-w-5xl flex-1 flex-col gap-12 px-4 py-12 sm:py-16">
      <HomeHero />
      <section
        aria-labelledby="available-tools"
        className="flex flex-col gap-4"
      >
        <h2 id="available-tools" className="text-lg font-medium">
          Available tools
        </h2>
        <PublicTools />
      </section>
      <SignedOutSections />
    </main>
  );
}
