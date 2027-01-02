import type { SourceControlMediaUrl } from "@t3tools/source-control-core/shared/definition";

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
/** Below the server, which may be mounted on a path, or below one of its repositories. */
const ATTACHMENT_PATH_PATTERN = new RegExp(`^((?:/[^/]+)*)/attachments/(${UUID})$`, "iu");
/** Gitea writes uploads into text without a leading slash, relative to the repository. */
const REPOSITORY_RELATIVE_ATTACHMENT_PATTERN = new RegExp(`^attachments/${UUID}$`, "iu");

export function forgejoMediaUrl(url: URL): SourceControlMediaUrl | null {
  // Uploads carry no query, so one, such as a signature, belongs to another host's URL.
  if (url.username || url.password || url.search) return null;
  const match = ATTACHMENT_PATH_PATTERN.exec(url.pathname);
  if (match === null) return null;
  const uuid = match[2]!.toLowerCase();
  return {
    fetchUrl: `${url.origin}${match[1]}/attachments/${uuid}`,
    fileName: uuid,
    // The id is minted per upload, so a URL never names different bytes.
    immutable: true,
  };
}

export function isForgejoRepositoryRelativePath(path: string): boolean {
  return REPOSITORY_RELATIVE_ATTACHMENT_PATTERN.test(path);
}
