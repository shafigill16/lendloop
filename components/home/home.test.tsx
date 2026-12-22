// The home page in each state it can be in, the sign-in link that returns to the page it came from,
// the header and footer, and the files in public/. Convex and the router are replaced by stand-ins
// that answer from `mock`, so no network or browser is needed.
import { readFileSync } from "node:fs";
import path from "node:path";
import type { ReactElement, ReactNode } from "react";
import { getFunctionName } from "convex/server";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, test, vi } from "vitest";

const mock = vi.hoisted(() => ({
  auth: "signedOut" as "loading" | "signedOut" | "ready",
  answers: {} as Record<string, unknown>,
  pathname: "/tools/k17abc",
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
  useMutation: () => vi.fn(),
}));

vi.mock("next/navigation", () => ({
  usePathname: () => mock.pathname,
}));

// The account menu is Clerk's, and needs a Clerk session to draw.
vi.mock("@clerk/nextjs", () => ({
  UserButton: () => <span>account menu</span>,
}));

import Home from "@/app/page";
import { Footer } from "@/components/Footer";
import { Header } from "@/components/Header";
import { MemberGate, signInHref } from "@/components/MemberGate";
import { ARCHITECTURE_ALT } from "@/components/home/HowItsBuilt";
import { DOC_LINKS, DOCS_FOLDER_URL, REPO_URL } from "@/components/home/links";

const root = path.resolve(__dirname, "..", "..");
const read = (file: string) => readFileSync(path.join(root, file), "utf8");
const bytes = (file: string) => readFileSync(path.join(root, file));

function render(page: ReactElement) {
  const html = renderToStaticMarkup(page);
  const text = html
    .replace(/<[^>]*>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
  return { html, text };
}

// A public listing is its id, name and category, and nothing else. The owner field here is only to
// prove that, were a query ever to send one, the page would not show it.
const listing = (id: string, name: string, category: string) => ({
  _id: id,
  name,
  category,
  ownerFirstName: "Ada",
});

beforeEach(() => {
  mock.auth = "signedOut";
  mock.answers = {};
  mock.pathname = "/tools/k17abc";
});

describe("the home page, signed out", () => {
  test("introduces the project, with the three extra sections", () => {
    const { html, text } = render(<Home />);
    expect(html.match(/<h1[ >]/g)).toHaveLength(1);
    expect(text).toContain("Borrow what you need. Lend what you don't.");
    expect(text).toContain("A demonstration project. Demo data may be deleted at any time.");
    expect(text).toContain("How it works");
    expect(text).toContain("List a tool");
    expect(text).toContain("Ask to borrow");
    expect(text).toContain("Get notified");
    expect(text).toContain("How it's built");
    expect(text).toContain("What it runs on");
    expect(text).toContain("What keeps it reliable and safe");
    expect(text).toContain("Documentation");
    for (const name of ["Next.js 16", "Convex", "Clerk", "n8n", "Resend", "Sentry", "AWS CDK"]) {
      expect(text).toContain(name);
    }
    expect(html).toContain('id="how-its-built"');
  });

  test("offers sign-in and a jump down to how it is built", () => {
    const { html, text } = render(<Home />);
    expect(text).toContain("Sign in to lend or borrow");
    expect(html).toContain('href="/sign-in"');
    expect(html).toContain('href="#how-its-built"');
    expect(text).toContain("See how it's built");
    expect(text).not.toContain("Browse tools");
  });

  test("draws the architecture picture with its description, and links to it full size", () => {
    const { html } = render(<Home />);
    expect(html).toContain('src="/architecture.svg"');
    expect(html).toContain(`alt="${ARCHITECTURE_ALT}"`);
    expect(html).toContain("min-w-[56rem]");
    expect(html).toContain('href="/architecture.svg"');
  });

  test("links to the source and the documents on GitHub, each in a new tab", () => {
    const { html } = render(<Home />);
    const expected = [
      "https://github.com/shafigill16/lendloop",
      "https://github.com/shafigill16/lendloop#readme",
      "https://github.com/shafigill16/lendloop/blob/main/docs/deploy.md",
      "https://github.com/shafigill16/lendloop/blob/main/docs/threat-model.md",
      "https://github.com/shafigill16/lendloop/tree/main/docs/adr",
    ];
    expect(DOC_LINKS.map((link) => link.href)).toEqual(expected);
    for (const href of expected) {
      expect(html).toMatch(
        new RegExp(`<a href="${href.replace(/[.#/]/g, "\\$&")}" target="_blank" rel="noopener noreferrer"`),
      );
    }
    for (const title of ["Source code", "README", "Deploy guide", "Threat model", "Decision records"]) {
      expect(html).toContain(title);
    }
  });

  test("lays the seven stack cards out 1, 2 and 4 across, so no card is left alone on a row", () => {
    const { html } = render(<Home />);
    expect(html).toContain("sm:grid-cols-2 lg:grid-cols-4");
  });

  test("has headings in order: one h1, then h2 sections, with h3 only inside them", () => {
    const { html } = render(<Home />);
    const levels = [...html.matchAll(/<h([1-6])[ >]/g)].map((m) => Number(m[1]));
    expect(levels[0]).toBe(1);
    for (let i = 1; i < levels.length; i++) {
      expect(levels[i]).toBeLessThanOrEqual(levels[i - 1] + 1);
    }
  });
});

describe("the home page, signed in or still loading", () => {
  test.each(["ready", "loading"] as const)("shows none of the introduction (%s)", (auth) => {
    mock.auth = auth;
    const { html, text } = render(<Home />);
    expect(html.match(/<h1[ >]/g)).toHaveLength(1);
    for (const heading of [
      "How it works",
      "How it's built",
      "What it runs on",
      "Documentation",
      "Sign in to lend or borrow",
      "See how it's built",
    ]) {
      expect(text).not.toContain(heading);
    }
    expect(html).not.toContain("architecture.svg");
    expect(html).not.toContain("github.com");
    expect(text).toContain("Available tools");
  });

  test("signed in: the way into the tools", () => {
    mock.auth = "ready";
    const { html, text } = render(<Home />);
    expect(text).toContain("Browse tools");
    expect(html).toContain('href="/tools"');
  });

  test("loading: a placeholder, no buttons", () => {
    mock.auth = "loading";
    const { text } = render(<Home />);
    expect(text).not.toContain("Browse tools");
  });
});

describe("the public tool list", () => {
  test("each card is a link to its page, named by tool and category, and shows nothing else", () => {
    mock.answers = {
      "tools:listPublic": [
        listing("k17abc", "Cordless drill", "power-tools"),
        listing("k17def", "Step ladder", "garden"),
      ],
    };
    const { html, text } = render(<Home />);
    expect(html).toContain('href="/tools/k17abc"');
    expect(html).toContain('href="/tools/k17def"');
    expect(html).toContain('aria-label="Cordless drill, Power tools"');
    expect(html).toContain('aria-label="Step ladder, Garden"');
    expect(text).toContain("Cordless drill");
    expect(text).not.toContain("Ada");
    expect(html).not.toContain("Ada");
  });

  test("says so when there are none, and while they load", () => {
    mock.answers = { "tools:listPublic": [] };
    expect(render(<Home />).text).toContain("No tools available to borrow right now.");
    mock.answers = {};
    expect(render(<Home />).text).toContain("Loading tools");
  });
});

describe("the sign-in link on a page for members", () => {
  const gate = () =>
    render(
      <MemberGate fallback={<p>loading</p>} signedOut="Sign in to see this.">
        <p>members only</p>
      </MemberGate>,
    ).html;

  test("comes back to the page it was on", () => {
    mock.pathname = "/tools/k17abc";
    expect(gate()).toContain('href="/sign-in?redirect_url=%2Ftools%2Fk17abc"');
  });

  test("drops the address when it could lead off this site", () => {
    for (const bad of ["//evil.example", "/\\evil.example", "https://evil.example/x", "javascript:alert(1)", "evil.example", "/a://b", ""]) {
      mock.pathname = bad;
      const html = gate();
      expect(html).toContain('href="/sign-in"');
      expect(html).not.toContain("redirect_url");
    }
  });

  test("signInHref gives only same-site paths", () => {
    expect(signInHref("/loans/j57abc")).toBe("/sign-in?redirect_url=%2Floans%2Fj57abc");
    expect(signInHref("//evil.example")).toBe("/sign-in");
    expect(signInHref(null)).toBe("/sign-in");
    expect(signInHref(undefined)).toBe("/sign-in");
    expect(signInHref("/ok\nnext")).toBe("/sign-in");
  });
});

describe("the header and footer", () => {
  test("the header shows the logo, named LendLoop home, linking to /", () => {
    const { html } = render(<Header />);
    expect(html).toMatch(/<a [^>]*href="\/"[^>]*aria-label="LendLoop home"|<a [^>]*aria-label="LendLoop home"[^>]*href="\/"/);
    expect(html).toContain("<svg");
    expect(html).toContain('aria-hidden="true"');
    expect(html).toContain(">LendLoop<");
  });

  test("the footer has Privacy, Source and Docs", () => {
    const { html } = render(<Footer />);
    expect(html).toContain('href="/privacy"');
    expect(html).toContain(`href="${REPO_URL}"`);
    expect(html).toContain(`href="${DOCS_FOLDER_URL}"`);
    expect(html).toContain("https://github.com/shafigill16/lendloop/tree/main/docs");
    expect(html).toContain(">Privacy<");
    expect(html).toContain(">Source<");
    expect(html).toContain(">Docs<");
    expect(html.match(/rel="noopener noreferrer"/g)).toHaveLength(2);
  });
});

describe("the files in public/", () => {
  test("the picture on the page is the one in docs/", () => {
    expect(bytes("public/architecture.svg").equals(bytes("docs/architecture.svg"))).toBe(true);
  });

  test("the logo and the favicon are the same drawing", () => {
    expect(bytes("public/logo.svg").equals(bytes("app/icon.svg"))).toBe(true);
    expect(read("public/logo.svg")).toContain('viewBox="0 0 64 64"');
  });

  test("the README uses the logo, and describes the picture in the page's words", () => {
    const readme = read("README.md");
    expect(readme).toContain('<img src="public/logo.svg" width="72" alt="LendLoop">');
    expect(readme).toContain(`alt="${ARCHITECTURE_ALT}"`);
  });
});

// The site is a plain demonstration. These words and ideas stay out of what a visitor reads and out
// of the code that writes it. They are split into pieces here so that this file does not hold them.
const BANNED = [
  ["emplo", "yer"],
  ["hi", "ring"],
  ["hi", "re"],
  ["inter", "view"],
  ["take", "-home"],
  ["appli", "cant"],
  ["recrui", "ter"],
  ["candi", "date"],
  ["jo", "b"],
  ["assign", "ment"],
  ["port", "folio"],
  ["res", "ume"],
  ["cover", " letter"],
].map((pieces) => pieces.join(""));
const BANNED_RE = new RegExp(`\\b(${BANNED.join("|")})`, "i");

const SOURCES = [
  "app/page.tsx",
  "components/Header.tsx",
  "components/Footer.tsx",
  "components/Logo.tsx",
  "components/MemberGate.tsx",
  "components/home/Documentation.tsx",
  "components/home/HomeHero.tsx",
  "components/home/HowItWorks.tsx",
  "components/home/HowItsBuilt.tsx",
  "components/home/PublicTools.tsx",
  "components/home/SignedOutSections.tsx",
  "components/tools/SignedOutTool.tsx",
  "components/home/links.ts",
  "public/logo.svg",
];

describe("neutral wording", () => {
  test("the rendered landing page, header and footer use none of the words", () => {
    mock.answers = { "tools:listPublic": [listing("k17abc", "Cordless drill", "power-tools")] };
    const { html } = render(
      <>
        <Header />
        <Home />
        <Footer />
      </>,
    );
    expect(html).not.toMatch(BANNED_RE);
  });

  test("nor does the code that writes them", () => {
    for (const file of SOURCES) {
      expect(read(file), file).not.toMatch(BANNED_RE);
    }
  });

  test("the page links only to this site, its automation host and its repository", () => {
    const allowed = [
      "lendloop.shafigill.com",
      "n8n.shafigill.com",
      "github.com/shafigill16/lendloop",
      "www.w3.org/2000/svg",
    ];
    for (const file of SOURCES) {
      for (const [url] of read(file).matchAll(/https?:\/\/[^\s"'`<>)]+/g)) {
        expect(
          allowed.some((host) => url.includes(`//${host}`)),
          `${file}: ${url}`,
        ).toBe(true);
      }
    }
  });
});
