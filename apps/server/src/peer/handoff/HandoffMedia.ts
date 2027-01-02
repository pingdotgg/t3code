// oxlint-disable effecttsgo/node-builtin-import -- reads open with O_NOFOLLOW, which Effect's FileSystem cannot pass
import {
  MAX_HANDOFF_REPLY_MEDIA,
  type OrchestratorMcpImportedMessage,
} from "@t3tools/contracts/orchestratorMcp";
import * as NodeFSP from "node:fs/promises";

import { hostPreviewMimeTypeFromExtension } from "@t3tools/shared/filePreview";
import { chatMarkdownImageSource } from "@t3tools/shared/markdownHast";
import {
  classifyMarkdownImageSource,
  safeDecodeURIComponent,
  splitMarkdownLinkSearchAndHash,
  viewedImageMarkdownSource,
} from "@t3tools/shared/markdownLinks";
import { mediaKindFromPath } from "@t3tools/shared/mediaPreview";
import { isWindowsAbsolutePath } from "@t3tools/shared/path";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { resolveCanonicalFile } from "../../assets/AssetAccess.ts";
import { toHostDrivePath } from "../../workspace/hostDrivePath.ts";
import { MAX_HANDOFF_BUNDLE_BYTES } from "./HandoffGit.ts";

const MAX_TOTAL_BYTES = 2 * MAX_HANDOFF_BUNDLE_BYTES;

/** Nesting deep enough overflows the parser. Such a reply keeps its paths rather than the move failing. */
const parsed = <A>(parse: () => Array<A>): Array<A> => {
  try {
    return parse();
  } catch (error) {
    if (error instanceof RangeError) return [];
    throw error;
  }
};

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
    embedding.toReversed().flatMap(({ text }) => parsed(() => chatMarkdownImageSources(text))),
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
    const images = parsed(() => chatMarkdownImages(text))
      .flatMap(({ source, title, start, end }) => {
        const file = targets.get(source);
        return file === undefined || start === undefined || end === undefined
          ? []
          : [{ source, title, file, start, end }];
      })
      // Back to front, so earlier offsets still hold.
      .toSorted((left, right) => right.start - left.start);
    let linked = text;
    for (const { source, title, file, start, end } of images) {
      // The folder here may hold what would end a destination, a srcset URL or a table cell.
      const moved = viewedImageMarkdownSource(file.replaceAll("\\", "/")).replace(
        /[\s<>"&|]/g,
        encodeURIComponent,
      );
      // A fragment picks a clip's time range or an SVG's view; `&` separates its parts.
      const fragment = splitMarkdownLinkSearchAndHash(source)
        .hash.replace(/[\s<>"|\\]/g, encodeURIComponent)
        .replaceAll("&", "&amp;");
      const target = moved + fragment;
      const next = linked.startsWith("![", start)
        ? linked.slice(0, start) +
          markdownImage(linked.slice(start, end), target, title) +
          linked.slice(end)
        : relinkTag(linked, start, source, target);
      if (next === linked) continue;
      linked = next;
      used.add(source);
    }
    return { text: linked, used };
  }),
);

/** The index after the `]` closing an image's alt text. Brackets in code spans do not count. */
const labelEnd = (image: string): number => {
  let depth = 0;
  for (let index = 1; index < image.length; index++) {
    if (image[index] === "\\") index++;
    else if (image[index] === "`") {
      const ticks = /^`+/.exec(image.slice(index))![0];
      const close = new RegExp(`(?<!\`)${ticks}(?!\`)`, "g");
      close.lastIndex = index + ticks.length;
      index = (close.exec(image) ? close.lastIndex : index + ticks.length) - 1;
    } else if (image[index] === "[") depth++;
    else if (image[index] === "]" && --depth === 0) return index + 1;
  }
  return image.length;
};

// Rewritten whole, so escapes and reference definitions need no matching.
const markdownImage = (written: string, target: string, title: string | undefined) =>
  `${written.slice(0, labelEnd(written))}(<${target}>${
    title === undefined ? "" : ` "${title.replace(/[\\"&|]/g, "\\$&")}"`
  })`;

// A tag inside a blockquote carries the quote's `>` on each line it spans.
const TAG = /<(?:img|source)(?=[\s/>])(?:\n(?:[ \t]*>)*|"[^"]*"|'[^']*'|[^>"'\n])*>/gi;
// Every attribute, so that text inside one value is never read as another.
const ATTRIBUTE = /(\s([^\s"'=<>/]+)\s*=\s*)("[^"]*"|'[^']*'|[^\s"'>]+)/g;

/**
 * Points the first tag at or after `from` that names `source` at `target`. The parser's offsets for
 * raw HTML fall short inside a blockquote, so the tag is found from the text.
 */
const relinkTag = (text: string, from: number, source: string, target: string): string => {
  const tags = new RegExp(TAG);
  tags.lastIndex = from;
  for (let tag = tags.exec(text); tag !== null; tag = tags.exec(text)) {
    const next = tag[0].replace(ATTRIBUTE, (match, prefix: string, name: string, value: string) => {
      const attribute = name.toLowerCase();
      if (attribute !== "src" && attribute !== "srcset") return match;
      const bare = value.replace(/^["']|["']$/g, "").replaceAll("&amp;", "&");
      const url = attribute === "src" ? bare : bare.trim().split(/,?\s+|,$/)[0];
      const read = chatMarkdownImageSource({ src: url })?.classifiedSrc;
      return read !== undefined && comparable(read) === comparable(source)
        ? `${prefix}"${target}"`
        : match;
    });
    if (next !== tag[0]) {
      return text.slice(0, tag.index) + next + text.slice(tag.index + tag[0].length);
    }
  }
  return text;
};

// Only Windows treats a backslash as a separator; elsewhere it is part of the name.
const comparable = (path: string) => {
  const decoded = safeDecodeURIComponent(path);
  return isWindowsAbsolutePath(decoded) ? decoded.replaceAll("\\", "/") : decoded;
};
