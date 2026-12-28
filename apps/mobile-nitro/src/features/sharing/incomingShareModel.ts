import {
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
} from "@t3tools/contracts/chatAttachment";
import type { IncomingSharePayload } from "app-t3platform";

export interface ParsedIncomingShare {
  readonly fingerprint: string;
  readonly text: string;
  readonly fileURLs: ReadonlyArray<string>;
  /** Files over the attachment limit, which are not in `fileURLs`. */
  readonly oversizedNames: ReadonlyArray<string>;
  readonly allFileURIs: ReadonlyArray<string>;
}

/** Deduplicated text & URL payloads joined by blank lines, matching apps/mobile's sharedText. */
export function sharedTextFromPayloads(payloads: ReadonlyArray<IncomingSharePayload>): string {
  const seen = new Set<string>();
  const values: string[] = [];
  for (const payload of payloads) {
    if (payload.shareType !== "text" && payload.shareType !== "url") continue;
    const value = payload.value.trim();
    if (!value || seen.has(value)) continue;
    seen.add(value);
    values.push(value);
  }
  return values.join("\n\n");
}

/** Stable fingerprint across retries so an interrupted ingest never duplicates a share. */
export function incomingShareFingerprint(payloads: ReadonlyArray<IncomingSharePayload>): string {
  return JSON.stringify(
    payloads.map((payload) => ({
      shareType: payload.shareType,
      mimeType: payload.mimeType,
      value: payload.value,
      originalName: payload.originalName,
    })),
  );
}

export function parseIncomingSharePayloads(
  payloads: ReadonlyArray<IncomingSharePayload>,
): ParsedIncomingShare | null {
  if (payloads.length === 0) return null;
  const text = sharedTextFromPayloads(payloads);
  const allFileURIs: string[] = [];
  const fileURLs: string[] = [];
  const oversizedNames: string[] = [];
  for (const payload of payloads) {
    if (
      payload.shareType === "image" ||
      payload.shareType === "video" ||
      payload.shareType === "audio" ||
      payload.shareType === "file"
    ) {
      const uri = payload.value.trim();
      if (!uri) continue;
      allFileURIs.push(uri);
      if (payload.shareType !== "image" && payload.sizeBytes > PROVIDER_SEND_TURN_MAX_FILE_BYTES) {
        oversizedNames.push(payload.originalName);
      } else {
        fileURLs.push(uri);
      }
    }
  }
  if (!text && allFileURIs.length === 0) return null;
  return {
    fingerprint: incomingShareFingerprint(payloads),
    text,
    fileURLs: fileURLs.slice(0, PROVIDER_SEND_TURN_MAX_ATTACHMENTS + 1),
    oversizedNames,
    allFileURIs,
  };
}

/** Appends shared text to an existing draft without clobbering what the user already typed. */
export function mergeSharedText(existing: string, shared: string): string {
  const cleanShared = shared.trim();
  if (!cleanShared) return existing;
  const cleanExisting = existing.trimEnd();
  if (!cleanExisting) return cleanShared;
  return `${cleanExisting}\n\n${cleanShared}`;
}
