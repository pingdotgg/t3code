// oxlint-disable effecttsgo/node-builtin-import -- reads open with O_NOFOLLOW, which Effect's FileSystem cannot pass
import {
  MAX_HANDOFF_REPLY_MEDIA,
  type OrchestratorMcpImportedMessage,
} from "@t3tools/contracts/orchestratorMcp";
import * as NodeFSP from "node:fs/promises";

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
import * as Schema from "effect/Schema";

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

export class HandoffMediaReadError extends Schema.TaggedError<HandoffMediaReadError>()(
  "HandoffMediaReadError",
  { cause: Schema.Defect() },
) {}

/** Reads a collected file, refusing a link swapped in since it was checked. */
export const read = (file: string) =>
  Effect.tryPromise({
    try: async () => {
      const handle = await NodeFSP.open(
        file,
        NodeFSP.constants.O_RDONLY | (NodeFSP.constants.O_NOFOLLOW ?? 0),
      );
      try {
        return await handle.readFile();
      } finally {
        await handle.close();
      }
    },
    catch: (cause) => new HandoffMediaReadError({ cause }),
  });

/**
 * Loads the function that points a reply's embeds at the files in `targets`, keyed by the source
 * as parsed. Only the images the renderer finds change, so code samples stay as written.
 */
export const loadRelink = Effect.promise(() => import("@t3tools/shared/markdownPipeline")).pipe(
  Effect.map(({ chatMarkdownImages }) => (text: string, targets: ReadonlyMap<string, string>) => {
    const used = new Set<string>();
    const images = chatMarkdownImages(text)
      .flatMap(({ source, start, end }) => {
        const file = targets.get(source);
        return file === undefined || start === undefined || end === undefined
          ? []
          : [{ source, file, start, end }];
      })
      // Back to front, so earlier offsets still hold.
      .toSorted((left, right) => right.start - left.start);
    let linked = text;
    for (const { source, file, start, end } of images) {
      const written = linked.slice(start, end);
      const next = rewrite(written, source, viewedImageMarkdownSource(file.replaceAll("\\", "/")));
      if (next === written) continue;
      linked = linked.slice(0, start) + next + linked.slice(end);
      used.add(source);
    }
    return { text: linked, used };
  }),
);

const ATTRIBUTE = /(\s(src|srcset)\s*=\s*)("[^"]*"|'[^']*'|[^\s>]+)/gi;

const rewrite = (written: string, source: string, target: string): string => {
  // Markdown images are rewritten whole: escapes and reference definitions need no matching.
  const markdown = /^!\[((?:\\.|[^\\\]])*)\]/.exec(written);
  if (markdown) return `![${markdown[1]}](<${target}>)`;
  const picture = /^<picture\b/i.test(written);
  return written.replace(ATTRIBUTE, (match, prefix: string, name: string, value: string) => {
    // An image's own tag has one source; a picture's variants are told apart by their paths.
    const bare = value.replace(/^["']|["']$/g, "").replaceAll("&amp;", "&");
    const matches = picture
      ? name.toLowerCase() === "srcset" &&
        safeDecodeURIComponent(bare) === safeDecodeURIComponent(source)
      : name.toLowerCase() === "src";
    return matches ? `${prefix}"${target}"` : match;
  });
};
