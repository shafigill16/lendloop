"use client";

import { usePathname, useRouter, useSearchParams } from "next/navigation";
import {
  CATEGORIES,
  CATEGORY_LABELS,
  type Category,
} from "@/convex/lib/constants";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

// The select's value for "no category". It is never in the address.
const ALL = "all";

// The category an address names, or undefined for no category and for anything that is not one
// of the seven. The query behind the list refuses a category it does not know, so a made-up
// ?category= is read as "All" instead of being passed on.
export function parseCategory(value: string | null): Category | undefined {
  return CATEGORIES.find((category) => category === value);
}

// All plus the seven categories, as a select. The choice lives in the address (?category=), so
// a filtered list can be bookmarked or shared, and the Back button leaves the page.
export function CategoryFilter({ value }: { value: Category | undefined }) {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();

  function choose(next: string) {
    const params = new URLSearchParams(searchParams.toString());
    const category = parseCategory(next);
    if (category === undefined) params.delete("category");
    else params.set("category", category);
    const query = params.toString();
    router.replace(query === "" ? pathname : `${pathname}?${query}`, {
      scroll: false,
    });
  }

  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor="category-filter">Category</Label>
      <Select value={value ?? ALL} onValueChange={choose}>
        <SelectTrigger id="category-filter" className="w-full sm:w-52">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={ALL}>All</SelectItem>
          {CATEGORIES.map((category) => (
            <SelectItem key={category} value={category}>
              {CATEGORY_LABELS[category]}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}
