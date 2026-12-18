// The accept page as it first draws, on the server. What it does once the browser has it (sign in
// with the ticket, record the use, go to /admin) needs Clerk and a browser, so it is proven in the
// live pass. Clerk, Convex and the router are replaced by stand-ins that never sign anyone in.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test, vi } from "vitest";

const mock = vi.hoisted(() => ({ search: new URLSearchParams() }));

vi.mock("next/navigation", () => ({
  useSearchParams: () => mock.search,
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
}));
vi.mock("@clerk/nextjs", () => ({
  useAuth: () => ({ isLoaded: false, isSignedIn: undefined, signOut: vi.fn() }),
  useSignIn: () => ({ signIn: {}, errors: {}, fetchStatus: "idle" }),
}));
vi.mock("convex/react", () => ({
  useConvexAuth: () => ({ isLoading: true, isAuthenticated: false }),
  useMutation: () => vi.fn(),
}));

import ReviewerAcceptPage from "./page";

// Fake, as everywhere in the tests.
const TOKEN = "t".repeat(48);

function render(query: string) {
  mock.search = new URLSearchParams(query);
  const html = renderToStaticMarkup(<ReviewerAcceptPage />);
  const text = html
    .replace(/<[^>]*>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
  return { html, text };
}

describe("the accept page", () => {
  test("shows the app's not-found page when there is no token", () => {
    const { html, text } = render("");
    expect(text).toContain("Page not found");
    expect(html).toContain("<main");
    expect(html).toContain('href="/"');
  });

  test("takes an empty token for no token", () => {
    expect(render("token=").text).toContain("Page not found");
  });

  test("does not take anything but token for a token", () => {
    const code = "c".repeat(40);
    const { html, text } = render(`code=${code}&ticket=${TOKEN}`);
    expect(text).toContain("Page not found");
    expect(html).not.toContain(code);
    expect(html).not.toContain(TOKEN);
  });

  test("with a token, says it is signing the visitor in, and does not show the not-found page", () => {
    const { text } = render(`token=${TOKEN}`);
    expect(text).toContain("Signing you in");
    expect(text).not.toContain("Page not found");
  });

  test("never writes the token into the page", () => {
    const { html } = render(`token=${TOKEN}`);
    expect(html).not.toContain(TOKEN);
  });
});
