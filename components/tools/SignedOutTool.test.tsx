// What a visitor who is signed out sees on a tool page: the tool's name and category when it is in
// the public list, the plain prompt when it is not, and a placeholder while the list loads.
import type { ReactNode } from "react";
import { getFunctionName } from "convex/server";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, test, vi } from "vitest";

const mock = vi.hoisted(() => ({
  auth: "signedOut" as "loading" | "signedOut" | "ready",
  answers: {} as Record<string, unknown>,
  toolId: "k17abc",
}));

vi.mock("convex/react", () => ({
  Authenticated: ({ children }: { children: ReactNode }) =>
    mock.auth === "ready" ? children : null,
  AuthLoading: ({ children }: { children: ReactNode }) =>
    mock.auth === "loading" ? children : null,
  Unauthenticated: ({ children }: { children: ReactNode }) =>
    mock.auth === "signedOut" ? children : null,
  useConvexAuth: () => ({
    isLoading: mock.auth === "loading",
    isAuthenticated: mock.auth === "ready",
  }),
  useQuery: (ref: never) => mock.answers[getFunctionName(ref)],
  useQueries: () => ({ tool: undefined }),
  useMutation: () => vi.fn(),
}));

vi.mock("next/navigation", () => ({
  useParams: () => ({ toolId: mock.toolId }),
  usePathname: () => `/tools/${mock.toolId}`,
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
}));

import ToolPage from "@/app/tools/[toolId]/page";

const SIGN_IN = "Sign in to lend or borrow";
const PLAIN = "Sign in to see this tool and ask to borrow it.";
const NAMED = "Sign in to see who lends it and ask to borrow it.";

const render = () => {
  const html = renderToStaticMarkup(<ToolPage />);
  const text = html.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
  return { html, text };
};

// What listPublic sends is its id, name and category. The owner field here only proves that, were
// one ever sent, it would not be shown.
const listed = [
  { _id: "k17abc", name: "Cordless drill", category: "power-tools", ownerFirstName: "Ada" },
  { _id: "k17def", name: "Step ladder", category: "garden", ownerFirstName: "Zebediah" },
];

beforeEach(() => {
  mock.auth = "signedOut";
  mock.answers = {};
  mock.toolId = "k17abc";
});

describe("a tool page, signed out", () => {
  test("shows the name as the heading, the category, and the sign-in link back to this page", () => {
    mock.answers = { "tools:listPublic": listed };
    const { html, text } = render();
    expect(html).toMatch(/<h1[^>]*>Cordless drill<\/h1>/);
    expect(html.match(/<h1[ >]/g)).toHaveLength(1);
    expect(text).toContain("Power tools");
    expect(text).toContain(NAMED);
    expect(text).not.toContain(PLAIN);
    expect(text).toContain(SIGN_IN);
    expect(html).toContain('href="/sign-in?redirect_url=%2Ftools%2Fk17abc"');
  });

  test("shows nothing about the owner, and nothing about other tools", () => {
    mock.answers = { "tools:listPublic": listed };
    const { html } = render();
    expect(html).not.toContain("Ada");
    expect(html).not.toContain("Zebediah");
    expect(html).not.toContain("Step ladder");
  });

  test("keeps the plain prompt for an id that is not in the public list", () => {
    mock.answers = { "tools:listPublic": listed };
    for (const id of ["k17zzz", "not-an-id", ""]) {
      mock.toolId = id;
      const { html, text } = render();
      expect(text).toContain(PLAIN);
      expect(text).not.toContain(NAMED);
      expect(text).toContain(SIGN_IN);
      expect(html).not.toContain("<h1");
      expect(html).not.toContain("Cordless drill");
    }
  });

  test("shows a placeholder while the list loads, never either sentence", () => {
    const { html, text } = render();
    expect(text).toContain("Loading tool");
    expect(html).toContain('aria-busy="true"');
    expect(text).not.toContain(PLAIN);
    expect(text).not.toContain(NAMED);
    expect(html).not.toContain("<h1");
    expect(text).toContain(SIGN_IN);
  });

  test("asks for the public list only when signed out", () => {
    mock.answers = { "tools:listPublic": listed };
    mock.auth = "loading";
    expect(render().text).not.toContain(NAMED);
    mock.auth = "ready";
    expect(render().text).not.toContain(NAMED);
  });
});
