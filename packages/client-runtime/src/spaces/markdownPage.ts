import type { EnvironmentId } from "@t2code/contracts/baseSchemas";
import {
  SpaceBlockId,
  SpaceCursorStaleError,
  SpaceId,
  SpacePageId,
  SpaceMutationAdmissionError,
  SpaceMutationId,
  type SpaceBlock,
  type SpaceBlocksAppendInput,
  type SpaceBlocksAppendResult,
  type SpaceLimits,
  type SpacePageGetResult,
  type SpacePageListInput,
  type SpacePageListResult,
  type SpaceReadBlocksInput,
  type SpaceReadBlocksResult,
} from "@t2code/contracts/spaces";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";

import { markedTextEnglish, translatableError, type MarkedText } from "../errors/translatable.ts";
import { copyTitle } from "./copyTitle.ts";
import { spaceBlocksFromMarkdown } from "./markdown.ts";
import { spaceBlocksToMarkdown } from "./markdownRender.ts";

const MAX_SAVED_BLOCKS = 1000;
const APPEND_CHUNK_BLOCKS = 100;
const TITLE_CHARACTERS = 80;
const DEFAULT_MAX_TITLE_BYTES = 512;
const READ_WINDOW_BLOCKS = 100;
const MAX_CHILD_TITLE_WINDOWS = 4;

const isStaleCursor = Schema.is(SpaceCursorStaleError);
const isAdmissionError = Schema.is(SpaceMutationAdmissionError);

const record = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : null;

/** The first line of a block's text, or "" when it has none. */
function blockLine(block: SpaceBlock): string {
  const content = record(block.content);
  if (block.type === "code")
    return typeof content?.text === "string" ? (content.text.split(/\r?\n/)[0] ?? "").trim() : "";
  const runs = Array.isArray(content?.runs) ? content.runs : [];
  return runs
    .map((run) => {
      const text = record(run)?.text;
      return typeof text === "string" ? text : "";
    })
    .join("")
    .trim();
}

const headingLevel = (block: SpaceBlock) => record(block.content)?.level;

function clipTitle(text: string, maxTitleBytes: number): string {
  const clipped = Array.from(text.trim()).slice(0, TITLE_CHARACTERS).join("").trim();
  return copyTitle(clipped, (title) => title, maxTitleBytes);
}

function titleOf(blocks: readonly SpaceBlock[], maxTitleBytes: number): string {
  const heading = blocks.find((block) => block.type === "heading" && blockLine(block) !== "");
  const source = heading ?? blocks.find((block) => blockLine(block) !== "");
  return source === undefined ? "" : clipTitle(blockLine(source), maxTitleBytes);
}

/** A page title for Markdown: its first heading, else its first line of text, clipped. */
export function markdownTitle(markdown: string, maxTitleBytes = DEFAULT_MAX_TITLE_BYTES): string {
  const { blocks } = spaceBlocksFromMarkdown(markdown, {
    mintId: () => SpaceBlockId.make("title"),
    maxBlocks: 50,
  });
  return titleOf(blocks, maxTitleBytes);
}

/** A file name for an exported page: no path or reserved characters, 100 characters at most. */
export function spacePageMarkdownFileName(title: string): string {
  const reserved = new Set(Array.from('<>:"/\\|?*'));
  const cleaned = Array.from(title)
    .map((character) => {
      const code = character.codePointAt(0) ?? 0;
      return code < 32 || code === 127 || reserved.has(character) ? " " : character;
    })
    .join("")
    .replace(/\s+/g, " ");
  const base = Array.from(cleaned).slice(0, 100).join("").trim().replace(/^\.+/, "").trim();
  return `${base === "" ? "Untitled page" : base}.md`;
}

export interface SpacePageMarkdownDeps {
  readonly getPage: (input: {
    readonly environmentId: EnvironmentId;
    readonly pageId: SpacePageId;
  }) => Promise<Pick<SpacePageGetResult, "page">>;
  readonly readBlocks: (input: SpaceReadBlocksInput) => Promise<SpaceReadBlocksResult>;
  readonly listChildren: (
    input: SpacePageListInput,
  ) => Promise<Pick<SpacePageListResult, "items" | "nextCursor">>;
  readonly limits?: Partial<Pick<SpaceLimits, "maxPageBlocks" | "maxBlockWindowBlocks">>;
}

/** The page's saved content as Markdown; a read that sees the page change is started again once. */
export async function readSpacePageMarkdown(
  target: { readonly environmentId: EnvironmentId; readonly pageId: SpacePageId },
  deps: SpacePageMarkdownDeps,
): Promise<{ readonly title: string; readonly markdown: string }> {
  const maxBlocks = deps.limits?.maxPageBlocks ?? Number.POSITIVE_INFINITY;
  const windowLimit = Math.min(
    READ_WINDOW_BLOCKS,
    deps.limits?.maxBlockWindowBlocks ?? READ_WINDOW_BLOCKS,
  );
  const readOnce = async () => {
    const { page } = await deps.getPage(target);
    const blocks: SpaceBlock[] = [];
    let cursor: SpaceReadBlocksResult["nextCursor"] = null;
    do {
      const window: SpaceReadBlocksResult = await deps.readBlocks({
        environmentId: target.environmentId,
        pageId: target.pageId,
        revision: page.revision,
        limit: windowLimit,
        ...(cursor === null ? {} : { cursor }),
      });
      if (window.revision !== page.revision)
        throw new SpaceCursorStaleError({ revision: window.revision });
      blocks.push(...window.blocks);
      cursor = window.nextCursor;
    } while (cursor !== null && blocks.length < maxBlocks);
    return { page, blocks: blocks.slice(0, maxBlocks) };
  };
  let read;
  try {
    read = await readOnce();
  } catch (error) {
    if (!isStaleCursor(error)) throw error;
    try {
      read = await readOnce();
    } catch (again) {
      if (isStaleCursor(again))
        throw Object.assign(
          translatableError(msg("The page changed while exporting. Try again.")),
          { cause: again },
        );
      throw again;
    }
  }
  const titles = new Map<SpacePageId, string>();
  if (read.blocks.some((block) => block.type === "child_page")) {
    let cursor: SpacePageListInput["cursor"];
    for (let windows = 0; windows < MAX_CHILD_TITLE_WINDOWS; windows++) {
      const listed = await deps.listChildren({
        environmentId: target.environmentId,
        spaceId: read.page.spaceId,
        parentPageId: target.pageId,
        ...(cursor === undefined ? {} : { cursor }),
      });
      for (const child of listed.items) titles.set(child.id, child.title);
      if (listed.nextCursor === null) break;
      cursor = listed.nextCursor;
    }
  }
  return { title: read.page.title, markdown: spaceBlocksToMarkdown(read.blocks, { titles }) };
}

export interface SpaceSavePageRef {
  readonly id: SpacePageId;
  readonly spaceId: SpaceId;
  readonly title: string;
}

export interface SaveMarkdownToSpacePageDeps {
  readonly newId: () => string;
  /** The server knows table blocks; off keeps Markdown tables as code blocks. */
  readonly tables?: boolean;
  /** False on servers without `spaces.blocks.append`. */
  readonly canAppend: boolean;
  readonly limits: Pick<SpaceLimits, "maxBlockBytes" | "maxDepth" | "maxTitleBytes">;
  /** Creates a page in the chosen space holding the first blocks. */
  readonly createPage: (
    title: string,
    blocks: ReadonlyArray<SpaceBlock>,
  ) => Promise<SpaceSavePageRef>;
  readonly getPage: (input: {
    readonly environmentId: EnvironmentId;
    readonly pageId: SpacePageId;
  }) => Promise<Pick<SpacePageGetResult, "mutationAdmission">>;
  readonly appendBlocks: (input: SpaceBlocksAppendInput) => Promise<SpaceBlocksAppendResult>;
}

/** A save that stopped after `saved` of `total` blocks reached `page`. */
export class SpaceSaveToPageError extends Schema.TaggedError<SpaceSaveToPageError>()(
  "SpaceSaveToPageError",
  {
    saved: Schema.Number,
    total: Schema.Number,
    page: Schema.Struct({ id: SpacePageId, spaceId: SpaceId, title: Schema.String }),
    failure: Schema.Unknown,
  },
) {
  override get message(): string {
    return markedTextEnglish(this.i18nMessage);
  }

  get i18nMessage(): MarkedText {
    return [
      msg`Saved ${{ saved: String(this.saved) }} of ${{ total: String(this.total) }} blocks before the save stopped.`,
    ];
  }
}

/** Whole root trees per chunk; a tree larger than a chunk is cut, and its orphaned blocks become roots. */
function chunkBlocks(blocks: readonly SpaceBlock[], size: number): SpaceBlock[][] {
  const trees: SpaceBlock[][] = [];
  for (const block of blocks) {
    const tree = trees.at(-1);
    if (block.parentId === null || tree === undefined) trees.push([block]);
    else tree.push(block);
  }
  const chunks: SpaceBlock[][] = [];
  let current: SpaceBlock[] = [];
  const flush = () => {
    if (current.length > 0) chunks.push(current);
    current = [];
  };
  for (const tree of trees) {
    if (tree.length > size) {
      flush();
      for (let start = 0; start < tree.length; start += size) {
        const slice = tree.slice(start, start + size);
        const ids = new Set(slice.map((block) => block.id));
        chunks.push(
          slice.map((block) =>
            block.parentId !== null && !ids.has(block.parentId)
              ? { ...block, parentId: null }
              : block,
          ),
        );
      }
      continue;
    }
    if (current.length + tree.length > size) flush();
    current.push(...tree);
  }
  flush();
  return chunks;
}

export type SaveMarkdownTarget =
  | { readonly kind: "page"; readonly page: SpaceSavePageRef }
  | { readonly kind: "new"; readonly title?: string };

/**
 * Saves Markdown as blocks: at the end of a page, or as a new page. Appends go in chunks of whole
 * block trees and are not atomic: a failure reports how many blocks the page already holds.
 */
export async function saveMarkdownToSpacePage(
  input: {
    readonly environmentId: EnvironmentId;
    readonly markdown: string;
    readonly target: SaveMarkdownTarget;
  },
  deps: SaveMarkdownToSpacePageDeps,
): Promise<{ page: SpaceSavePageRef; saved: number; truncated: boolean }> {
  const converted = spaceBlocksFromMarkdown(input.markdown, {
    mintId: () => SpaceBlockId.make(deps.newId()),
    maxBlocks: MAX_SAVED_BLOCKS,
    maxBlockBytes: deps.limits.maxBlockBytes,
    maxDepth: deps.limits.maxDepth,
    tables: deps.tables === true,
  });
  const target = input.target;
  let blocks = converted.blocks;
  let title = "";
  if (target.kind === "new") {
    title =
      target.title === undefined
        ? titleOf(blocks, deps.limits.maxTitleBytes)
        : clipTitle(target.title, deps.limits.maxTitleBytes);
    const first = blocks[0];
    if (
      first !== undefined &&
      first.parentId === null &&
      first.type === "heading" &&
      headingLevel(first) === 1 &&
      title !== "" &&
      blockLine(first) === title
    )
      blocks = blocks.slice(1);
  } else if (!deps.canAppend) {
    throw translatableError(msg("This server can't add to existing pages."));
  }
  const chunks = chunkBlocks(blocks, APPEND_CHUNK_BLOCKS);
  const total = blocks.length;

  const appendChunk = async (pageId: SpacePageId, chunk: SpaceBlock[]) => {
    const send = async (reuse: SpaceMutationId | null) => {
      const admission = (await deps.getPage({ environmentId: input.environmentId, pageId }))
        .mutationAdmission;
      return deps.appendBlocks({
        environmentId: input.environmentId,
        mutationId: reuse ?? SpaceMutationId.make(deps.newId()),
        receiptEpoch: admission.epoch,
        pageId,
        blocks: chunk,
      });
    };
    try {
      await send(null);
    } catch (error) {
      // A refused epoch never applied the chunk, so a new admission starts a new request.
      if (!isAdmissionError(error)) throw error;
      await send(null);
    }
  };

  let page: SpaceSavePageRef;
  let saved = 0;
  let rest = chunks;
  if (target.kind === "new") {
    const first = chunks[0] ?? [];
    page = await deps.createPage(title, first);
    saved = first.length;
    rest = chunks.slice(1);
    if (!deps.canAppend) return { page, saved, truncated: converted.truncated || rest.length > 0 };
  } else {
    page = target.page;
  }
  for (const chunk of rest) {
    try {
      await appendChunk(page.id, chunk);
    } catch (error) {
      throw new SpaceSaveToPageError({ saved, total, page, failure: error });
    }
    saved += chunk.length;
  }
  return { page, saved, truncated: converted.truncated };
}
