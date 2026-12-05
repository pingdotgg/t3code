import type { AssetResource, EnvironmentId } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom } from "effect/reactivity";
import { fetch } from "expo/fetch";

import {
  FULL_FILE_TEXT_MAX_BYTES,
  readFullFileTextResponse,
} from "@t3tools/client-runtime/file-preview";

import { useAssetUrlState } from "../../state/assets";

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
            FULL_FILE_TEXT_MAX_BYTES,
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
