import type { APIRoute } from "astro";

import { GITHUB_REPOSITORY_URL, RELEASES_URL, SECURITY_ADVISORY_URL } from "../lib/site";
import { SITE_TAGLINE } from "../lib/seo";

export const GET: APIRoute = () => {
  const body = `# L3 Code

> ${SITE_TAGLINE} L3 Code is an unofficial fork. The host runs the agents and clients connect over localhost, LAN, Tailscale, or desktop-managed SSH.

- [User guide](${GITHUB_REPOSITORY_URL}/tree/main/docs/user)
- [Desktop downloads](${RELEASES_URL})
- [Source code and build instructions](${GITHUB_REPOSITORY_URL})
- [Fork notice](${GITHUB_REPOSITORY_URL}/blob/main/NOTICE)
- [Report a security vulnerability](${SECURITY_ADVISORY_URL})
`;
  return new Response(body, { headers: { "Content-Type": "text/plain; charset=utf-8" } });
};
