import { isStandaloneIssueLink } from "@t3tools/client-runtime/issue-links";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";

// A self-hosted forge's issue link parses only as its provider's; the resolver then needs a
// project bound to that host, as apps/web's resolveIssueLinkTarget.
const SELF_HOSTED_ISSUE_KINDS = ["github", "gitlab", "forgejo", "bitbucket", "azure-devops"];

/** Whether a URL is shaped like a git host's issue link, judged by its shape alone. */
export const parsesAsIssue = (url: string) =>
  sourceControlClients.parseIssueUrl(url) !== null ||
  SELF_HOSTED_ISSUE_KINDS.some(
    (kind) =>
      sourceControlClients.find(kind) !== undefined &&
      sourceControlClients.parseIssueUrl(
        url,
        kind as Parameters<typeof sourceControlClients.parseIssueUrl>[1],
      ) !== null,
  );

/** Whether a link may name an issue some project can show: a git host's or a standalone tracker's. */
export const mayBeIssueLink = (url: string): boolean => {
  try {
    return parsesAsIssue(url) || isStandaloneIssueLink(url);
  } catch {
    return false;
  }
};
