import type { SourceControlMediaUrl } from "@t3tools/source-control-core/shared/definition";

/** `[/{organization}]/{project}/_apis/git/repositories/{repository}/pullRequests/{id}/attachments/{name}` */
const ATTACHMENT_PATH =
  /^(?:\/([\w-]+))?\/([^/]+)\/_apis\/git\/repositories\/([^/]+)\/pullRequests\/(\d+)\/attachments\/([^/]+)$/u;
const LEGACY_HOST = /^[\w-]+\.visualstudio\.com$/u;

export interface AzureDevOpsAttachment {
  readonly organizationUrl: string;
  readonly project: string;
  readonly repository: string;
  readonly pullRequestId: string;
  readonly fileName: string;
}

/**
 * A pull request attachment, which Azure serves only to a signed-in request. Only Azure DevOps
 * Services hosts qualify: the URL comes from a body anyone can write, and `az` must not send its
 * credential to any other host.
 */
export function parseAzureDevOpsAttachment(url: URL): AzureDevOpsAttachment | null {
  if (url.protocol !== "https:" || url.username || url.password || url.port) return null;
  const match = ATTACHMENT_PATH.exec(url.pathname);
  if (match === null) return null;
  const [, organization, project, repository, pullRequestId, fileName] = match;
  let organizationUrl: string;
  if (url.hostname === "dev.azure.com" && organization !== undefined) {
    organizationUrl = `${url.origin}/${organization}`;
  } else if (
    LEGACY_HOST.test(url.hostname) &&
    (organization === undefined || organization.toLowerCase() === "defaultcollection")
  ) {
    // A legacy host is the organization; its only collection may be named in the path.
    organizationUrl = url.origin;
  } else {
    return null;
  }
  let decoded: Array<string>;
  try {
    decoded = [project!, repository!, fileName!].map(decodeURIComponent);
  } catch {
    return null;
  }
  if (decoded.some((part) => /[\p{Cc}\\/]/u.test(part))) return null;
  return {
    organizationUrl,
    project: decoded[0]!,
    repository: decoded[1]!,
    pullRequestId: pullRequestId!,
    fileName: decoded[2]!,
  };
}

export function azureDevOpsMediaUrl(url: URL): SourceControlMediaUrl | null {
  const attachment = parseAzureDevOpsAttachment(url);
  return attachment === null
    ? null
    : { fetchUrl: `${url.origin}${url.pathname}`, fileName: attachment.fileName };
}
