import type { SourceControlMediaUrl } from "@t3tools/source-control-core/shared/definition";

/**
 * A work item's attachment, which Azure DevOps serves only to a signed-in request. Inline
 * images in descriptions, acceptance criteria and comments are attachments too:
 * `https://dev.azure.com/{organization}[/{project}]/_apis/wit/attachments/{guid}?fileName=…`,
 * or `https://{organization}.visualstudio.com[/{project}]/…` on a legacy organization.
 */
export interface AzureDevOpsAttachment {
  /** The organization's URL, which is all `az devops invoke` is told to reach. */
  readonly organizationUrl: string;
  readonly organization: string;
  /** The attachment's GUID; it is the whole address, and its bytes never change. */
  readonly id: string;
  readonly fileName: string;
}

const GUID = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/iu;
const SEGMENT = /^[\w.-]+$/u;
const LEGACY_HOST = /^([a-z\d][a-z\d-]*)\.visualstudio\.com$/iu;
const IMAGE_EXTENSIONS = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp", "svg"]);
const VIDEO_EXTENSIONS = new Set(["mp4", "mov", "webm", "m4v"]);

function cleanFileName(value: string | null): string {
  const name = (value ?? "").replace(/[\p{Cc}\\/]/gu, "").trim();
  return name.length > 0 ? name.slice(0, 200) : "azure-devops-attachment";
}

/** The attachment a URL names, or null for anything else, including a URL with credentials. */
export function azureDevOpsAttachment(url: URL): AzureDevOpsAttachment | null {
  if (url.protocol !== "https:" || url.port !== "" || url.username || url.password) return null;
  const host = url.hostname.toLowerCase();
  const parts = url.pathname.split("/").filter((part) => part.length > 0);
  // `…/_apis/wit/attachments/{guid}`, with the organization and an optional project before it.
  const at = parts.length - 4;
  if (
    at < 0 ||
    parts[at]?.toLowerCase() !== "_apis" ||
    parts[at + 1]?.toLowerCase() !== "wit" ||
    parts[at + 2]?.toLowerCase() !== "attachments" ||
    !GUID.test(parts[at + 3] ?? "")
  ) {
    return null;
  }
  const before = parts.slice(0, at);
  // The organization is what `az` is told to reach, so it is plain; a project, which may hold
  // spaces, is only skipped, but it may not hide another path separator.
  if (before[0] !== undefined && !SEGMENT.test(before[0])) return null;
  if (before.slice(1).some((part) => /%(?:2f|5c)|\\/iu.test(part))) return null;
  const id = parts[at + 3]!.toLowerCase();
  const fileName = cleanFileName(url.searchParams.get("fileName"));
  if (host === "dev.azure.com") {
    const organization = before[0];
    if (organization === undefined || before.length > 2) return null;
    return {
      organizationUrl: `https://dev.azure.com/${organization}`,
      organization,
      id,
      fileName,
    };
  }
  const legacy = LEGACY_HOST.exec(host);
  if (legacy === null || before.length > 2) return null;
  return { organizationUrl: `https://${host}`, organization: legacy[1]!, id, fileName };
}

/** The one spelling an attachment is fetched and cached by: no project, and its file name. */
export function azureDevOpsAttachmentFetchUrl(attachment: AzureDevOpsAttachment): string {
  return `${attachment.organizationUrl}/_apis/wit/attachments/${attachment.id}?fileName=${encodeURIComponent(attachment.fileName)}`;
}

export function azureDevOpsMediaUrl(url: URL): SourceControlMediaUrl | null {
  const attachment = azureDevOpsAttachment(url);
  if (attachment === null) return null;
  const extension = attachment.fileName.split(".").pop()?.toLowerCase() ?? "";
  return {
    fetchUrl: azureDevOpsAttachmentFetchUrl(attachment),
    fileName: attachment.fileName,
    kind: IMAGE_EXTENSIONS.has(extension)
      ? "image"
      : VIDEO_EXTENSIONS.has(extension)
        ? "video"
        : "unknown",
    immutable: true,
  };
}
