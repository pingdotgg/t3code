import type { SharedArtifact } from "@t3tools/contracts/sharedArtifact";
import {
  SHARED_ARTIFACT_FILE_ROUTE,
  SHARED_ARTIFACT_ROUTE,
} from "@t3tools/contracts/sharedArtifactPaths";

/** The secret half of the link. Browsers keep the hash out of requests, logs and referrers. */
export function linkCredential(): string {
  try {
    return decodeURIComponent(window.location.hash.slice(1)).trim();
  } catch {
    return "";
  }
}

/** The answer, or null for a link that was turned off, expired, or never was one. */
async function post(route: string, credential: string, signal: AbortSignal) {
  if (credential === "") return null;
  const response = await fetch(route, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ credential }),
    // The visitor may be the owner, signed in to T4 on this address. The link alone must do.
    credentials: "omit",
    signal,
  });
  if (response.status === 403) return null;
  if (!response.ok) throw new Error(`The file could not be loaded (${response.status}).`);
  return response;
}

/** Resolves to null when the link does not work. Rejects when the machine cannot be reached. */
export async function openSharedArtifact(
  credential: string,
  options: {
    readonly signal: AbortSignal;
    readonly onDetails: (shared: SharedArtifact) => void;
    /** From 0 to 1. */
    readonly onProgress: (progress: number) => void;
  },
): Promise<{ readonly shared: SharedArtifact; readonly file: File } | null> {
  const { signal } = options;
  const details = await post(SHARED_ARTIFACT_ROUTE, credential, signal);
  if (details === null) return null;
  // Our own server wrote it, and a schema decoder would double the size of this page.
  const shared: SharedArtifact = await details.json();
  options.onDetails(shared);
  const answer = await post(SHARED_ARTIFACT_FILE_ROUTE, credential, signal);
  if (answer === null) return null;
  const reader = answer.body?.getReader();
  const chunks: Array<Uint8Array<ArrayBuffer>> = [];
  let received = 0;
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    received += value.byteLength;
    options.onProgress(Math.min(1, received / Math.max(1, shared.sizeBytes)));
  }
  return { shared, file: new File(chunks, shared.fileName, { type: shared.mimeType }) };
}
