import type { SourceControlMediaUrl } from "@t3tools/source-control-core/shared/definition";

const ORG = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
const ATTACHMENT =
  /^\/([^/]+)\/_apis\/git\/repositories\/([^/]+)\/pullrequests\/(\d+)\/attachments\/([^/]+)$/iu;

function decode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function routeValue(segment: string): string | null {
  const value = decode(segment);
  if (value === "." || value === ".." || /[\p{Cc}\\/]/u.test(value)) return null;
  return encodeURIComponent(value);
}

export function azureDevOpsPullRequestAttachment(url: URL) {
  if (url.protocol !== "https:" || url.port || url.username || url.password) return null;
  const legacy = url.hostname.endsWith(".visualstudio.com");
  if (url.hostname !== "dev.azure.com" && !legacy) return null;

  const slash = url.pathname.indexOf("/", 1);
  if (!legacy && slash < 0) return null;
  const org = legacy
    ? url.hostname.slice(0, -".visualstudio.com".length)
    : decode(url.pathname.slice(1, slash)).toLowerCase();
  if (!ORG.test(org)) return null;
  const path = legacy
    ? url.pathname.replace(/^\/defaultcollection(?=\/)/iu, "")
    : url.pathname.slice(slash);
  const match = ATTACHMENT.exec(path);
  if (!match) return null;

  const project = routeValue(match[1]!);
  const repository = routeValue(match[2]!);
  const pullRequestId = Number(match[3]);
  const fileName = routeValue(match[4]!);
  if (!project || !repository || !fileName) return null;
  if (!Number.isSafeInteger(pullRequestId) || pullRequestId < 1) return null;

  const organization = legacy ? `https://${url.hostname}` : `https://dev.azure.com/${org}`;
  return { organization, project, repository, pullRequestId, fileName };
}

export function azureDevOpsMediaUrl(url: URL): SourceControlMediaUrl | null {
  const attachment = azureDevOpsPullRequestAttachment(url);
  if (!attachment) return null;
  const { organization, project, repository, pullRequestId, fileName } = attachment;
  return {
    fetchUrl: `${organization}/${project}/_apis/git/repositories/${repository}/pullRequests/${pullRequestId}/attachments/${fileName}`,
    fileName: decode(fileName),
  };
}
