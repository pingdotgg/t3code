import { IssueTrackerKind } from "@t3tools/contracts/issue";

export const CABRICODE_KIND = IssueTrackerKind.make("cabricode");
/** The same for every instance; the address of the one an issue lives on is its `workspace`. */
export const CABRICODE_HOST = "cabricode";

/** `https://<cloud>/cabricode/issue/<SCOPE>-<n>`, keeping the cloud's address as the workspace. */
export function parseCabriCodeIssueUrl(url: URL) {
  const [, product, resource, key, ...rest] = url.pathname.split("/");
  if (url.protocol !== "https:" || product !== "cabricode" || resource !== "issue") return null;
  if (key === undefined || rest.length > 0) return null;
  const scope = /^([A-Z][A-Z0-9_]*)-[1-9][0-9]*$/.exec(key)?.[1];
  return scope === undefined ? null : { host: CABRICODE_HOST, workspace: url.host, scope, key };
}
