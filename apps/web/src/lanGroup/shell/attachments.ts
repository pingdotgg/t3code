import {
  LAN_GROUP_HOST_PREFIX,
  LAN_GROUP_INLINE_IMAGE_TYPES,
  LAN_GROUP_LOCAL_ATTACHMENT_PATH,
  type LanGroupId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as ManagedRuntime from "effect/ManagedRuntime";
import { HttpClient, HttpClientResponse } from "effect/http";
import { msg } from "gt-react";

import { resolvePrimaryEnvironmentHttpUrl } from "../../environments/primary";
import * as PrimaryEnvironmentHttpLayer from "../../environments/primary/httpLayer";
import { m } from "../../i18n/messages";
import { getLanGroupClient } from "../client/hooks";

/** Image types the chat shows; the host serves only these inline, after checking the bytes. */
export function isInlineImageType(mimeType: string): boolean {
  return (LAN_GROUP_INLINE_IMAGE_TYPES as ReadonlyArray<string>).includes(mimeType);
}

/** The group port's own address for a file, which the browser page reads with its cookie. */
export function browserFileUrl(groupId: LanGroupId, attachmentId: string): string {
  return `${LAN_GROUP_HOST_PREFIX}/attachments/${encodeURIComponent(attachmentId)}?group=${encodeURIComponent(groupId)}`;
}

/** The app's own server, which reads hosted groups' files from its store and joined ones' from the host. */
export function localFilePath(groupId: LanGroupId, attachmentId: string): string {
  return `${LAN_GROUP_LOCAL_ATTACHMENT_PATH}/${encodeURIComponent(groupId)}/${encodeURIComponent(attachmentId)}`;
}

const primaryHttp = ManagedRuntime.make(PrimaryEnvironmentHttpLayer.layer);
// Object URLs live as long as the page, so a file shown again is not fetched again.
const loaded = new Map<string, Promise<string>>();

const fetchLocalFile = (path: string) =>
  primaryHttp.runPromise(
    Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient;
      const response = yield* client
        .get(resolvePrimaryEnvironmentHttpUrl(path))
        .pipe(Effect.flatMap(HttpClientResponse.filterStatusOk));
      const bytes = yield* response.arrayBuffer;
      return URL.createObjectURL(
        new Blob([bytes], { type: response.headers["content-type"] ?? "" }),
      );
    }),
  );

/**
 * A URL this page can show or save a group file from: the group port's own for the browser page,
 * a copy fetched through this app's server on the desktop. Rejects when the file cannot be read.
 */
export function loadLanGroupFile(groupId: LanGroupId, attachmentId: string): Promise<string> {
  const client = getLanGroupClient();
  if (client.kind === "browser") return Promise.resolve(browserFileUrl(groupId, attachmentId));
  if (client.kind === "fake") {
    const url = client.fileUrl?.(attachmentId) ?? null;
    return url === null
      ? Promise.reject(new Error(m(msg("Files are not available in the demo data."))))
      : Promise.resolve(url);
  }
  const key = `${groupId}/${attachmentId}`;
  const cached = loaded.get(key);
  if (cached !== undefined) return cached;
  const next = fetchLocalFile(localFilePath(groupId, attachmentId));
  loaded.set(key, next);
  // A failed read is tried again next time.
  next.catch(() => loaded.delete(key));
  return next;
}
