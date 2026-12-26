import type { AssetResource } from "@t3tools/contracts/assets";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useAtomValue } from "@effect/atom-react";
import { readFullFileTextResponse } from "@t3tools/client-runtime/file-preview";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { fetch } from "expo/fetch";

import { useShownValue } from "../../lib/useShownValue";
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
  const [uri, , sizeBytes] = JSON.parse(key) as [string, string, number];
  return Atom.make(
    // React Native's own fetch buffers the whole body; expo/fetch streams it, so the cap holds.
    Effect.tryPromise({
      try: async (signal) => {
        const controller = new AbortController();
        const abort = () => controller.abort();
        if (signal.aborted) {
          controller.abort();
        } else {
          signal.addEventListener("abort", abort, { once: true });
        }
        try {
          const response = await fetch(uri, {
            signal: controller.signal,
            headers: { "Cache-Control": "no-cache" },
          });
          return await readFullFileTextResponse(response, { sizeBytes });
        } finally {
          signal.removeEventListener("abort", abort);
          // On iOS, expo/fetch reader.cancel() stops delivery without cancelling URLSessionTask.
          controller.abort();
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
  /** The file's size on the host; a shorter download was cut off, so its text is not shown. */
  readonly sizeBytes: number;
}): string | null {
  const assetUrl = useAssetUrlState(input.environmentId, input.resource, input.revision);
  const uri = input.resource !== null && assetUrl._tag === "Success" ? assetUrl.url : null;
  const result = useAtomValue(
    uri === null
      ? noFullFileTextAtom
      : fullFileTextAtom(JSON.stringify([uri, input.revision, input.sizeBytes])),
  );
  // The caller keeps showing the 1 MB preview and its partial-file notice.
  return useShownValue(
    JSON.stringify([input.environmentId, input.resource, input.revision]),
    AsyncResult.isSuccess(result) ? result.value : null,
  );
}
