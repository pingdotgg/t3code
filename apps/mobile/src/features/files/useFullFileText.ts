import type { AssetResource, EnvironmentId } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { readFullFileTextResponse } from "@t3tools/client-runtime/file-preview";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom } from "effect/reactivity";
import { fetch } from "expo/fetch";

import { useAssetUrlState } from "../../state/assets";

class FullFileTextReadError extends Schema.TaggedError<FullFileTextReadError>()(
  "FullFileTextReadError",
  { cause: Schema.Defect() },
) {}

/**
 * A refresh can keep the URL, so the key also carries the revision it downloads for. No idle TTL:
 * the revision cannot see a same-size edit, so a reopened file downloads its text again.
 */
const fullFileTextAtom = Atom.family((key: string) => {
  const [uri] = JSON.parse(key) as [string, string];
  return Atom.make(
    Effect.tryPromise({
      try: async (signal) => {
        // The reader's cancel stops delivery but not the iOS download, so the request is aborted.
        const request = new AbortController();
        const abort = () => request.abort();
        signal.addEventListener("abort", abort, { once: true });
        if (signal.aborted) abort();
        try {
          // React Native's own fetch buffers the whole body; expo/fetch streams it, so the cap
          // holds for a response without Content-Length and for a file that grew.
          const response = await fetch(uri, {
            signal: request.signal,
            headers: { "Cache-Control": "no-cache" },
          });
          return await readFullFileTextResponse(response);
        } finally {
          signal.removeEventListener("abort", abort);
          abort();
        }
      },
      catch: (cause) => new FullFileTextReadError({ cause }),
    }),
  ).pipe(Atom.withLabel(`full-file-text:${key}`));
});

const noFullFileTextAtom = Atom.make(AsyncResult.success(null));

/**
 * Downloads a workspace file's full text past the 1 MB RPC preview; null while loading, after a
 * failure, or when `resource` is null. A new `revision` downloads it again.
 */
export function useFullFileText(input: {
  readonly environmentId: EnvironmentId | null;
  /** An attachment download: workspace-file URLs serve only previewable types. */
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
