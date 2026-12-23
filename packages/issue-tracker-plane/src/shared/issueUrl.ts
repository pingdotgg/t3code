import { IssueTrackerKind } from "@t3tools/contracts";

export const PLANE_KIND = IssueTrackerKind.make("plane");
export const PLANE_HOST = "plane.so";

export function planeOrigin(url: URL) {
  if (url.username || url.password) return null;
  if (url.protocol === "https:") {
    return url.host === "api.plane.so" ? "https://app.plane.so" : url.origin;
  }
  return url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
    ? url.origin
    : null;
}

export const isWorkspaceSlug = (slug: string) => /^[a-z0-9_-]+$/i.test(slug);

// Links survive a change of account. Qualify a self-hosted slug with the instance so
// its ENG-1 cannot be mistaken for another installation's (or Plane Cloud's) ENG-1.
export function planeWorkspace(origin: string, slug: string) {
  return origin === "https://app.plane.so" ? slug : `${origin.replace(/^https:\/\//, "")}/${slug}`;
}

export function parsePlaneIssueUrl(url: URL) {
  const origin = planeOrigin(url);
  const match = /^\/([\w-]+)\/browse\/(([a-z0-9_]+)-[1-9]\d*)\/?$/i.exec(url.pathname);
  if (!origin || !match || origin !== url.origin) return null;
  const workspace = planeWorkspace(origin, match[1]!.toLowerCase());
  return {
    host: PLANE_HOST,
    workspace,
    scope: `${workspace}/${match[3]!.toUpperCase()}`,
    key: match[2]!.toUpperCase(),
  };
}
