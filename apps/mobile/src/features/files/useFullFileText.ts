import type { AssetResource, EnvironmentId } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom } from "effect/reactivity";
import { fetch } from "expo/fetch";

import { useAssetUrlState } from "../../state/assets";

// Whole-file reads past this stay on the 1 MB RPC preview; a phone lays out every source row.
export const MOBILE_FULL_FILE_MAX_BYTES = 8 * 1024 * 1024;

/** Streams a 200 UTF-8 text response up to `maxBytes`, even when chunked without Content-Length. */
export async function readFullFileTextResponse(
  response: {
    readonly status: number;
    readonly headers: { get(name: string): string | null };
    readonly body: ReadableStream<Uint8Array> | null;
  },
  signal: AbortSignal,
  maxBytes = MOBILE_FULL_FILE_MAX_BYTES,
  onAbort?: () => void,
): Promise<string | null> {
  const headerLength = Number(response.headers.get("content-length") ?? Number.NaN);
  const reader =
    !signal.aborted &&
    response.status === 200 &&
    !(Number.isFinite(headerLength) && headerLength > maxBytes)
      ? response.body?.getReader()
      : null;
  if (!reader) {
    onAbort?.();
    void response.body?.cancel().catch(() => undefined);
    return null;
  }
  const cancel = () => void reader.cancel().catch(() => undefined);
  signal.addEventListener("abort", cancel, { once: true });
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (let next = await reader.read(); !next.done; next = await reader.read()) {
      if (signal.aborted || (length += next.value.byteLength) > maxBytes) {
        onAbort?.();
        return null;
      }
      chunks.push(next.value);
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    await reader.cancel().catch(() => undefined);
  }
  if (signal.aborted) return null;
  let bytes: Uint8Array;
  if (chunks.length === 1) {
    bytes = chunks[0]!;
  } else {
    bytes = new Uint8Array(length);
    for (let i = 0, offset = 0; i < chunks.length; i++) {
      bytes.set(chunks[i]!, offset);
      offset += chunks[i]!.byteLength;
    }
  }
  if (bytes.includes(0)) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

/**
 * A refresh can keep the URL, so the key also carries the revision it downloads for. No idle TTL:
 * the revision cannot see a same-size edit, so a reopened file downloads its text again.
 */
const fullFileTextAtom = Atom.family((key: string) => {
  const [uri] = JSON.parse(key) as [string, string];
  return Atom.make(
    Effect.tryPromise({
      try: async (signal) => {
        if (signal.aborted) return null;
        const controller = new AbortController();
        const abort = () => controller.abort();
        signal.addEventListener("abort", abort, { once: true });
        try {
          const response = await fetch(uri, {
            signal: controller.signal,
            headers: { "Cache-Control": "no-cache" },
          });
          return await readFullFileTextResponse(
            response,
            controller.signal,
            MOBILE_FULL_FILE_MAX_BYTES,
            abort,
          );
        } finally {
          signal.removeEventListener("abort", abort);
        }
      },
      catch: () => null,
    }).pipe(Effect.orElseSucceed(() => null)),
  ).pipe(Atom.withLabel(`full-file-text:${key}`));
});

const noFullFileTextAtom = Atom.make(AsyncResult.success(null));

/**
 * Downloads a workspace file's full text past the 1 MB RPC preview; null while loading, after a
 * failure, or when disabled. A new `revision` downloads it again.
 */
export function useFullFileText(input: {
  readonly environmentId: EnvironmentId | null;
  readonly resource: AssetResource | null;
  readonly revision: string;
}): string | null {
  const assetUrl = useAssetUrlState(input.environmentId, input.resource, input.revision);
  const uri = input.resource !== null && assetUrl._tag === "Success" ? assetUrl.url : null;
  const result = useAtomValue(
    uri === null ? noFullFileTextAtom : fullFileTextAtom(JSON.stringify([uri, input.revision])),
  );
  // The caller keeps showing the 1 MB preview and its partial-file notice.
  return AsyncResult.isSuccess(result) ? result.value : null;
}
