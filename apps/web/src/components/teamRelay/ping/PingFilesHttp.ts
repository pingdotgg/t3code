import { isDirectUploadConnection } from "@t3tools/client-runtime/connection";
import { resolveAssetUrl } from "@t3tools/client-runtime/state/assets";
import { isLikelyBinaryBytes } from "@t3tools/client-runtime/state/ping-files";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { teamRelayFailure } from "@t3tools/client-runtime/state/team-relay";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { PROVIDER_SEND_TURN_MAX_FILE_BYTES } from "@t3tools/contracts/chatAttachment";
import {
  PING_FILES_MAX_TEXT_PREVIEW_BYTES,
  PING_FILES_MAX_UPLOAD_BYTES,
  type PingFileDownloadUrlInput,
} from "@t3tools/contracts/pingFiles";
import type { ServerConfig } from "@t3tools/contracts/server";
import type { TeamRelayAttachment } from "@t3tools/contracts/teamRelayChat";
import { msg, type useMessages } from "gt-react";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { readPreparedConnection } from "~/state/session";
import { teamRelayEnvironment } from "~/state/teamRelay";
import type { TeamRelayImagePreviewSource } from "../TeamRelayAttachments";
import {
  cachedTeamRelayImagePreview,
  loadTeamRelayImagePreviewFromUrl,
} from "../teamRelayImagePreview.logic";

export type PingFileUploadResult =
  | { readonly ok: true; readonly attachment: TeamRelayAttachment }
  | { readonly ok: false; readonly error: string };

export type PingFileDownloadResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly error: string };

type MessageResolver = ReturnType<typeof useMessages>;

/**
 * Direct routes (local, LAN, Tailscale) can stream up to Blossom's 100 MiB cap; tunneled/relayed
 * routes enforce the same 50 MB limit as chat attachments (`isDirectRouteRequest`).
 */
export function pingFileUploadLimit(
  config: Pick<ServerConfig, "environment"> | undefined,
  environmentId: EnvironmentId,
): { readonly maxBytes: number; readonly indirect: boolean } {
  const connection = readPreparedConnection(environmentId);
  const tailscalePeer = config?.environment.capabilities.fileAttachments?.tailscalePeer;
  const direct = isDirectUploadConnection(connection, tailscalePeer);
  return direct
    ? { maxBytes: PING_FILES_MAX_UPLOAD_BYTES, indirect: false }
    : { maxBytes: PROVIDER_SEND_TURN_MAX_FILE_BYTES, indirect: true };
}

/**
 * Streams a browser `File` directly to the server's signed upload route without reading it into
 * base64 or holding the whole file in JS memory.
 */
export async function uploadPingFile(
  environmentId: EnvironmentId,
  groupId: string,
  file: File,
  resolveMessage: MessageResolver,
): Promise<PingFileUploadResult> {
  const mime = file.type || "application/octet-stream";
  const minted = await runAtomCommand(
    appAtomRegistry,
    teamRelayEnvironment.pingFileUploadUrl,
    { environmentId, input: { groupId, name: file.name, mime, size: file.size } },
    { reportFailure: false },
  );
  if (minted._tag === "Failure") {
    return {
      ok: false,
      error:
        teamRelayFailure(squashAtomCommandFailure(minted)) ??
        resolveMessage(msg("Could not start the upload.")),
    };
  }
  const connection = readPreparedConnection(environmentId);
  if (!connection) {
    return { ok: false, error: resolveMessage(msg("Not connected to this server.")) };
  }
  const url = resolveAssetUrl(connection.httpBaseUrl, minted.value.relativeUrl);
  if (!url) {
    return { ok: false, error: resolveMessage(msg("Could not resolve the upload address.")) };
  }
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": mime },
      body: file,
    });
    if (!response.ok) {
      const detail = (await response.text().catch(() => "")).trim();
      return {
        ok: false,
        error: detail || resolveMessage(msg`Upload failed (HTTP ${{ status: response.status }}).`),
      };
    }
    const payload = (await response.json()) as { readonly attachment?: TeamRelayAttachment };
    if (!payload.attachment) {
      return { ok: false, error: resolveMessage(msg("The server returned no file record.")) };
    }
    return { ok: true, attachment: payload.attachment };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : resolveMessage(msg("The upload failed.")),
    };
  }
}

/** Mints a short-lived signed streaming URL for downloading or previewing a Ping file. */
export async function mintPingFileUrl(
  environmentId: EnvironmentId,
  input: PingFileDownloadUrlInput,
): Promise<string | null> {
  const minted = await runAtomCommand(
    appAtomRegistry,
    teamRelayEnvironment.pingFileDownloadUrl,
    { environmentId, input },
    { reportFailure: false },
  );
  if (minted._tag !== "Success") return null;
  const connection = readPreparedConnection(environmentId);
  if (!connection) return null;
  return resolveAssetUrl(connection.httpBaseUrl, minted.value.relativeUrl);
}

/** Streams a Ping file download directly through the browser without buffering it in JS memory. */
export async function triggerPingFileDownload(
  environmentId: EnvironmentId,
  attachment: TeamRelayAttachment,
  resolveMessage: MessageResolver,
): Promise<PingFileDownloadResult> {
  const minted = await runAtomCommand(
    appAtomRegistry,
    teamRelayEnvironment.pingFileDownloadUrl,
    {
      environmentId,
      input: {
        sha256: attachment.sha256,
        name: attachment.name,
        mime: attachment.mime,
        download: true,
      },
    },
    { reportFailure: false },
  );
  if (minted._tag !== "Success") {
    return {
      ok: false,
      error:
        teamRelayFailure(squashAtomCommandFailure(minted)) ??
        resolveMessage(msg("Could not download that file.")),
    };
  }
  const connection = readPreparedConnection(environmentId);
  const url = connection ? resolveAssetUrl(connection.httpBaseUrl, minted.value.relativeUrl) : null;
  if (!url) {
    return { ok: false, error: resolveMessage(msg("Not connected to this server.")) };
  }
  const link = document.createElement("a");
  link.href = url;
  link.download = attachment.name;
  link.rel = "noopener noreferrer";
  link.click();
  return { ok: true };
}

export interface PingTextPreviewResult {
  readonly text: string;
  readonly truncated: boolean;
  readonly binary: boolean;
}

/** Fetches at most 512 KiB of a text or code attachment for safe, bounded source preview. */
export async function fetchPingTextPreview(
  environmentId: EnvironmentId,
  attachment: TeamRelayAttachment,
  resolveMessage: MessageResolver,
  signal?: AbortSignal,
): Promise<PingTextPreviewResult> {
  const url = await mintPingFileUrl(environmentId, {
    sha256: attachment.sha256,
    name: attachment.name,
    mime: attachment.mime,
    maxBytes: PING_FILES_MAX_TEXT_PREVIEW_BYTES,
  });
  if (!url) throw new Error(resolveMessage(msg("Could not prepare file preview.")));
  const response = await fetch(url, signal ? { signal } : undefined);
  if (!response.ok) {
    const detail = (await response.text().catch(() => "")).trim();
    throw new Error(
      detail || resolveMessage(msg`Could not load file (HTTP ${{ status: response.status }}).`),
    );
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (isLikelyBinaryBytes(bytes)) {
    return { text: "", truncated: false, binary: true };
  }
  const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  return {
    text,
    truncated: attachment.size > PING_FILES_MAX_TEXT_PREVIEW_BYTES,
    binary: false,
  };
}

/** Switches image previews to signed streaming URLs when `pingFeatures.files` is enabled. */
export function pingFilesImagePreviews(
  environmentId: EnvironmentId,
  filesEnabled: boolean,
  fallback: TeamRelayImagePreviewSource,
): TeamRelayImagePreviewSource {
  if (!filesEnabled) return fallback;
  return {
    cached: (attachment) => cachedTeamRelayImagePreview(`${environmentId}:${attachment.sha256}`),
    load: (attachment) =>
      loadTeamRelayImagePreviewFromUrl(
        `${environmentId}:${attachment.sha256}`,
        attachment,
        (file) =>
          mintPingFileUrl(environmentId, {
            sha256: file.sha256,
            name: file.name,
            mime: file.mime,
          }),
      ),
  };
}
