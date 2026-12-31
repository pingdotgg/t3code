import {
  MAX_HANDOFF_REPLY_MEDIA,
  type OrchestratorMcpImportedMessage,
} from "@t3tools/contracts/orchestratorMcp";
import { hostPreviewMimeTypeFromExtension } from "@t3tools/shared/filePreview";
import {
  classifyMarkdownImageSource,
  safeDecodeURIComponent,
  viewedImageMarkdownSource,
} from "@t3tools/shared/markdownLinks";
import { mediaKindFromPath } from "@t3tools/shared/mediaPreview";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { resolveCanonicalFile } from "../../assets/AssetAccess.ts";
import { toHostDrivePath } from "../../workspace/hostDrivePath.ts";
import { MAX_HANDOFF_BUNDLE_BYTES } from "./HandoffGit.ts";

const MAX_TOTAL_BYTES = 2 * MAX_HANDOFF_BUNDLE_BYTES;

/**
 * The files the agent's replies embed by absolute path, newest reply first. Relative paths name
 * files in the checkout, which moves on its own. Only what clients could already load here
 * qualifies; a missing or oversized file stays behind.
 */
export const collect = Effect.fn("HandoffMedia.collect")(function* (
  messages: ReadonlyArray<OrchestratorMcpImportedMessage>,
  workspaceRoot: string | undefined,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const embedding = messages.filter(
    ({ role, text }) => role === "assistant" && /!\[|<img\b/i.test(text),
  );
  if (embedding.length === 0) return [];
  const { chatMarkdownImageSources } = yield* Effect.promise(
    () => import("@t3tools/shared/markdownPipeline"),
  );
  const sources = new Set(
    embedding.toReversed().flatMap(({ text }) => chatMarkdownImageSources(text)),
  );
  const files = [];
  let room = MAX_TOTAL_BYTES;
  for (const source of sources) {
    if (files.length === MAX_HANDOFF_REPLY_MEDIA) break;
    const classified = classifyMarkdownImageSource(source, workspaceRoot);
    if (classified._tag !== "WorkspaceFile" || classified.relative) continue;
    const file = yield* toHostDrivePath(classified.path).pipe(
      Effect.flatMap(resolveCanonicalFile),
      Effect.orElseSucceed(() => null),
    );
    // The resolved name decides: a link called shot.png can lead to any file.
    if (file === null || mediaKindFromPath(file) === null) continue;
    const mimeType = hostPreviewMimeTypeFromExtension(path.extname(file));
    const bytes = yield* fileSystem.stat(file).pipe(
      Effect.map((info) => Number(info.size)),
      Effect.orElseSucceed(() => 0),
    );
    if (mimeType === null || bytes === 0 || bytes > Math.min(room, MAX_HANDOFF_BUNDLE_BYTES)) {
      continue;
    }
    room -= bytes;
    files.push({ source, file, name: path.basename(file), mimeType, bytes });
  }
  return files;
});

/** Points a reply's embeds of `source` at `file`, or undefined when it has none to change. */
export const relink = (text: string, source: string, file: string): string | undefined => {
  const target = viewedImageMarkdownSource(file.replaceAll("\\", "/"));
  // The renderer percent-encodes spaces and non-ASCII names; the reply may hold either form.
  const written = [...new Set([source, safeDecodeURIComponent(source)])]
    .map((form) => form.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&"))
    .join("|");
  const linked = text
    .replace(
      new RegExp(`(\\]\\(\\s*)(?:<(?:${written})>|(?:${written})(?=[\\s)]))`, "g"),
      (_match, open: string) => `${open}<${target}>`,
    )
    .replace(
      new RegExp(`(\\bsrc=(["']))(?:${written})(?=\\2)`, "gi"),
      (_match, open: string) => `${open}${target}`,
    );
  return linked === text ? undefined : linked;
};
