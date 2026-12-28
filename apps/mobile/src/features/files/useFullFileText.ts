import type { AssetResource } from "@t3tools/contracts/assets";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { useAtomValue } from "@effect/atom-react";
import * as Effect from "effect/Effect";
import { fetch } from "expo/fetch";
import {
  type DownloadProgress,
  withDownloadProgress,
} from "@t3tools/client-runtime/download-progress";
import { filePreviewResponseSize, readPreviewBytes } from "@t3tools/client-runtime/file-preview";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useMemo } from "react";

import { useShownValue } from "../../lib/useShownValue";
import { useAssetUrlState } from "../../state/assets";

// Whole-file reads past this stay on the 1 MB RPC preview; a phone lays out every source row.
export const MOBILE_FULL_FILE_MAX_BYTES = 8 * 1024 * 1024;

const fullFileProgress = Atom.family((_key: string) => Atom.make<DownloadProgress | null>(null));

/**
 * A refresh can keep the URL, so the key also carries the revision it downloads for. No idle TTL:
 * the revision cannot see a same-size edit, so a reopened file downloads its text again.
 */
const fullFileTextAtom = Atom.family((key: string) => {
  const [uri] = JSON.parse(key) as [string, string];
  return Atom.make((get) =>
    Effect.tryPromise({
      try: (signal) =>
        withDownloadProgress(
          signal,
          (value) => get.set(fullFileProgress(key), value),
          async (update) => {
            const response = await fetch(uri, { signal, headers: { "Cache-Control": "no-store" } });
            const size = filePreviewResponseSize(response);
            if (!response.ok || (size ?? 0) > MOBILE_FULL_FILE_MAX_BYTES) {
              await response.body?.cancel();
              return null;
            }
            // A host file can grow after the RPC preview. Bound the stream even without a length.
            const bytes = await readPreviewBytes(
              response,
              signal,
              MOBILE_FULL_FILE_MAX_BYTES + 1,
              size ?? 0,
              update,
            );
            return bytes.length > MOBILE_FULL_FILE_MAX_BYTES
              ? null
              : new TextDecoder().decode(bytes);
          },
        ),
      catch: () => "file-read-failed" as const,
    }),
  ).pipe(Atom.withLabel("mobile:full-file-text"));
});

const noFullFileTextAtom = Atom.make(AsyncResult.success(null));

/**
 * Downloads a thread file's full text past the 1 MB RPC preview; null while loading, after a
 * failure, or when disabled. A new `revision` downloads it again.
 */
export function useFullFileText(input: {
  readonly environmentId: EnvironmentId | null;
  readonly threadId: ThreadId | null;
  readonly absolutePath: string | null;
  readonly revision: string;
}) {
  const { threadId, absolutePath } = input;
  // Workspace-file URLs serve only previewable types; an attachment download serves any file.
  const resource = useMemo<AssetResource | null>(
    () =>
      threadId === null || absolutePath === null
        ? null
        : { _tag: "media-file", threadId, path: absolutePath, disposition: "attachment" },
    [threadId, absolutePath],
  );
  const assetUrl = useAssetUrlState(input.environmentId, resource, input.revision);
  const uri = resource !== null && assetUrl._tag === "Success" ? assetUrl.url : null;
  const key = JSON.stringify([uri, input.revision]);
  const result = useAtomValue(uri === null ? noFullFileTextAtom : fullFileTextAtom(key));
  // The caller keeps showing the 1 MB preview and its partial-file notice.
  const text = useShownValue(
    JSON.stringify([input.environmentId, resource, input.revision]),
    AsyncResult.isSuccess(result) ? result.value : null,
  );
  return { text, progress: fullFileProgress(key) };
}
