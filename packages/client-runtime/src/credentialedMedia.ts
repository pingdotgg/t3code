import {
  ISSUE_TRACKER_MEDIA_ASSET,
  SOURCE_CONTROL_MEDIA_ASSET,
  type AssetResource,
} from "@t3tools/contracts";
import { LINEAR_KIND } from "@t3tools/issue-tracker-linear/shared/issueUrl";
import { linearUploadMediaUrl } from "@t3tools/issue-tracker-linear/shared/mediaUrl";

import { sourceControlClients } from "./sourceControlClients.ts";

export interface CredentialedMediaLocation {
  readonly cwd: string;
  readonly repository?: string | undefined;
}

export type CredentialedMediaResource = Extract<
  AssetResource,
  { readonly _tag: typeof SOURCE_CONTROL_MEDIA_ASSET | typeof ISSUE_TRACKER_MEDIA_ASSET }
>;

/**
 * Media a git host or issue tracker serves only to its credential, as the resource the server
 * fetches it through. `fallbackUrl` is what to load directly when the server cannot.
 */
export function credentialedMedia(
  url: string,
  location: CredentialedMediaLocation,
): {
  readonly resource: CredentialedMediaResource;
  readonly fallbackUrl: string;
  readonly immutable: boolean;
} | null {
  const host = sourceControlClients.mediaUrl(url);
  if (host !== null) {
    return {
      resource: {
        _tag: SOURCE_CONTROL_MEDIA_ASSET,
        cwd: location.cwd,
        url: host.fetchUrl,
        ...(location.repository ? { repository: location.repository } : {}),
      },
      fallbackUrl: host.fetchUrl,
      immutable: host.immutable === true,
    };
  }
  let linear: ReturnType<typeof linearUploadMediaUrl>;
  try {
    linear = linearUploadMediaUrl(new URL(url));
  } catch {
    return null;
  }
  if (linear === null) return null;
  return {
    resource: { _tag: ISSUE_TRACKER_MEDIA_ASSET, tracker: LINEAR_KIND, url: linear.fetchUrl },
    // Linear's own signature may still be good when the server cannot fetch the file.
    fallbackUrl: url,
    immutable: true,
  };
}
