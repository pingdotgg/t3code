import {
  parseIncomingShareTargetId,
  type IncomingShareTarget,
} from "@t3tools/client-runtime/incoming-share-target";
import { PROVIDER_SEND_TURN_MAX_ATTACHMENTS } from "@t3tools/contracts/chatAttachment";
import type { IncomingSharePayload } from "app-t3platform";

export interface ParsedIncomingShare {
  readonly fingerprint: string;
  readonly targetId: string | null;
  readonly target: IncomingShareTarget | null;
  readonly text: string;
  readonly fileURLs: ReadonlyArray<string>;
  /** Files over the attachment limit, which native code did not keep. */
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
export function incomingShareFingerprint(
  payloads: ReadonlyArray<IncomingSharePayload>,
  targetId?: string | null,
): string {
  const base = JSON.stringify(
    payloads.map((payload) => ({
      shareType: payload.shareType,
      mimeType: payload.mimeType,
      value: payload.value,
      originalName: payload.originalName,
    })),
  );
  const cleanTargetId = targetId?.trim() ?? "";
  return cleanTargetId ? `${cleanTargetId}\u001F${base}` : base;
}

export function parseIncomingSharePayloads(
  payloads: ReadonlyArray<IncomingSharePayload>,
  targetId?: string | null,
): ParsedIncomingShare | null {
  if (payloads.length === 0) return null;
  const text = sharedTextFromPayloads(payloads);
  const allFileURIs: string[] = [];
  const oversizedNames: string[] = [];
  for (const payload of payloads) {
    if (payload.shareType === "too-large") {
      oversizedNames.push(payload.originalName);
    } else if (
      payload.shareType === "image" ||
      payload.shareType === "video" ||
      payload.shareType === "audio" ||
      payload.shareType === "file"
    ) {
      const uri = payload.value.trim();
      if (uri) allFileURIs.push(uri);
    }
  }
  if (!text && allFileURIs.length === 0 && oversizedNames.length === 0) return null;
  const cleanTargetId = targetId?.trim() || null;
  return {
    fingerprint: incomingShareFingerprint(payloads, cleanTargetId),
    targetId: cleanTargetId,
    target: parseIncomingShareTargetId(cleanTargetId),
    text,
    fileURLs: allFileURIs.slice(0, PROVIDER_SEND_TURN_MAX_ATTACHMENTS + 1),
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
