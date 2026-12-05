import type { APIRoute } from "astro";

import { GITHUB_REPOSITORY_URL, SECURITY_ADVISORY_URL } from "../../lib/site";

// RFC 9116 requires an Expires date. Deriving it from the build keeps the file valid as long as
// the site deploys at least once a year.
const ONE_YEAR_MS = 365 * 24 * 60 * 60 * 1000;

export const GET: APIRoute = ({ site }) => {
  const body = [
    `Contact: ${SECURITY_ADVISORY_URL}`,
    `Policy: ${GITHUB_REPOSITORY_URL}/blob/main/SECURITY.md`,
    ...(site ? [`Canonical: ${new URL("/.well-known/security.txt", site).href}`] : []),
    "Preferred-Languages: en",
    `Expires: ${new Date(Date.now() + ONE_YEAR_MS).toISOString()}`,
    "",
  ].join("\n");
  return new Response(body, { headers: { "Content-Type": "text/plain; charset=utf-8" } });
};
