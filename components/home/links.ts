// The only addresses the public pages link out to.
export const REPO_URL = "https://github.com/shafigill16/lendloop";

export const DOC_LINKS = [
  {
    title: "Source code",
    detail: "The whole repository.",
    href: REPO_URL,
  },
  {
    title: "README",
    detail: "What it is, how to run it, and its known limits.",
    href: `${REPO_URL}#readme`,
  },
  {
    title: "Deploy guide",
    detail: "How each part is set up and put live.",
    href: `${REPO_URL}/blob/main/docs/deploy.md`,
  },
  {
    title: "Threat model",
    detail: "What is protected, from whom, and how.",
    href: `${REPO_URL}/blob/main/docs/threat-model.md`,
  },
  {
    title: "Decision records",
    detail: "Why each main choice was made.",
    href: `${REPO_URL}/tree/main/docs/adr`,
  },
] as const;

export const DOCS_FOLDER_URL = `${REPO_URL}/tree/main/docs`;
