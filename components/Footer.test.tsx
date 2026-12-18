// The footer every page gets from the root layout, with the link to the public privacy page.
import type { ReactElement, ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test, vi } from "vitest";

// The layout loads its fonts through Next's build step, which does not run here.
vi.mock("next/font/google", () => ({
  Geist: () => ({ variable: "geist" }),
  Geist_Mono: () => ({ variable: "geist-mono" }),
}));

// It opens a Convex connection at import time, which needs a real address.
vi.mock("@/components/ConvexClientProvider", () => ({
  default: ({ children }: { children: ReactNode }) => children,
}));

import RootLayout from "@/app/layout";
import { Footer } from "@/components/Footer";

// Every element in a React tree, found without drawing it, so the layout need not run Clerk.
function types(node: ReactNode): unknown[] {
  if (Array.isArray(node)) return node.flatMap(types);
  if (typeof node !== "object" || node === null || !("props" in node)) return [];
  const element = node as ReactElement<{ children?: ReactNode }>;
  return [element.type, ...types(element.props.children)];
}

describe("the footer", () => {
  test("links to the privacy page", () => {
    const html = renderToStaticMarkup(<Footer />);
    expect(html).toContain('href="/privacy"');
    expect(html).toContain(">Privacy<");
  });

  test("is part of the root layout", () => {
    const tree = RootLayout({ children: <main /> } as never);
    expect(types(tree)).toContain(Footer);
  });
});
