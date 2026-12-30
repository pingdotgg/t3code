import type { CabriCodeSandboxConfig } from "@t3tools/contracts/cabricodeCloud";

/** Encoded separators and dots, which a server may read as a way out of an allowed address. */
const HIDDEN_PATH = /%(?:2e|2f|5c|25|0)/i;

/** The address in the one form that is compared and sent, or undefined when it is not allowed. */
export const parseRepoUrl = (text: string): string | undefined => {
  const url = URL.parse(text);
  return url?.protocol === "https:" &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash &&
    !HIDDEN_PATH.test(url.pathname)
    ? url.href
    : undefined;
};

/** `https://github.com/acme` allows `acme/web` and not `acme-labs/web`. */
export const isAllowedRepo = (
  repoUrl: string,
  { allowedRepos }: Pick<CabriCodeSandboxConfig, "allowedRepos">,
): boolean =>
  allowedRepos === undefined ||
  allowedRepos.some((allowed) => {
    const base = allowed.replace(/\/+$/, "");
    return [base, `${base}.git`].includes(repoUrl) || repoUrl.startsWith(`${base}/`);
  });
