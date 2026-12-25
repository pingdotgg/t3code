// oxlint-disable effecttsgo/node-builtin-import -- snapshot hashes use the platform SHA-256 implementation.
import * as NodeCrypto from "node:crypto";
import {
  SPACE_CONTEXT_LIMITS,
  SpaceContextCaptureResult,
  type SpaceContextCaptureInput,
  type SpaceContextSnapshot,
} from "@t2code/contracts/composerContext";
import * as C from "@t2code/contracts/spaces";
import {
  sanitizeComposerContextLabel,
  serializeSpaceContextSnapshotForHash,
} from "@t2code/shared/composerContextReferences";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SqlError from "effect/sql/SqlError";
import * as BlockKinds from "./BlockKinds.ts";
import { snapshotLine } from "./blockText.ts";
import * as BlockStore from "./BlockStore.ts";
import * as PageStore from "./PageStore.ts";
import * as ReferenceStore from "./ReferenceStore.ts";
import * as SpacesSql from "./SpacesSql.ts";
import * as SyncedBlocks from "./SyncedBlocks.ts";
import { byteLength } from "./CorePolicy.ts";

const captureLimits = { pages: 8, blocks: 256, depth: 16, bytes: 2_097_152 } as const;
const marker = "\n… truncated …";
const knownBlock = Schema.decodeUnknownOption(C.SpaceKnownBlock);
const strictDatabase = Schema.decodeUnknownOption(C.SpaceDatabaseBlock, {
  onExcessProperty: "error",
});
const validResult = Schema.is(SpaceContextCaptureResult);

function clip(text: string, chars: number, bytes: number) {
  let end = 0;
  let size = 0;
  for (const point of text) {
    const nextSize = Buffer.byteLength(point, "utf8");
    if (end + point.length > chars || size + nextSize > bytes) break;
    end += point.length;
    size += nextSize;
  }
  return { text: text.slice(0, end), truncated: end < text.length };
}

function blockText(block: C.SpaceBlock) {
  const pane = BlockKinds.strictTabPaneBlock(block);
  if (pane) return `### ${clip(pane.content.title, 100, 400).text}`;
  const known = Option.getOrUndefined(knownBlock(block));
  if (!known) return "[Unsupported block]";
  const content = known.content;
  if ("runs" in content) return content.runs.map((run) => run.text).join("");
  if ("text" in content) return content.text;
  if ("assetId" in content)
    return `[${known.type} ${content.assetId}]${content.caption ? ` ${content.caption.map((run) => run.text).join("")}` : ""}`;
  if ("pageId" in content) return `[child_page ${content.pageId}]`;
  return "---";
}

type Source = Omit<SpaceContextSnapshot["sources"][number], "blockIds"> & {
  blockIds: C.SpaceBlockId[];
};
interface Frame {
  pageId: C.SpacePageId;
  parentId: C.SpaceBlockId | null;
  after: { rank: string; id: string } | null;
  depth: number;
  only?: C.SpaceBlockId;
}
interface Header {
  readonly block_id: string;
  readonly rank: string;
  readonly payload_bytes: number;
}

export const capture = Effect.fn("SpacesContextSnapshot.capture")(function* (
  input: SpaceContextCaptureInput,
): Effect.fn.Return<
  SpaceContextCaptureResult,
  C.SpaceServiceError | SqlError.SqlError,
  SpacesSql.SpacesSql
> {
  const resolved = yield* ReferenceStore.resolve(input.target);
  if (resolved.status !== "resolved" && resolved.status !== "merged")
    return { status: resolved.status === "deleted" ? "deleted" : "unavailable" };
  const sql = yield* SpacesSql.SpacesSql;
  const root = resolved.page;
  const title = clip(root.title, 200, 800).text;
  const sources: Source[] = [
    {
      environmentId: input.environmentId,
      spaceId: root.spaceId,
      pageId: root.id,
      revision: root.revision,
      blockIds: [],
    },
  ];
  const pages = new Set([root.id]);
  const blocks = new Set<C.SpaceBlockId>();
  const expandedSynced = new Set<string>();
  let inspected = 0;
  let inspectedBytes = 0;
  let text = "";
  let lines = 0;
  let truncated = false;
  const stack: Frame[] = [
    {
      pageId: root.id,
      parentId: null,
      after: null,
      depth: 1,
      ...(input.target.kind === "block" && resolved.blockId ? { only: resolved.blockId } : {}),
    },
  ];
  const record = () => {
    const base = {
      version: 1 as const,
      contextId: input.contextId,
      label: sanitizeComposerContextLabel(title || "Untitled page", input.target.kind),
      title,
      environmentId: input.environmentId,
      spaceId: root.spaceId,
      pageId: root.id,
      snapshot: {
        version: 1 as const,
        includeChildPages: input.includeChildPages ?? false,
        truncated,
        text,
        sources,
        contentHash: `sha256:${"0".repeat(64)}`,
      },
    };
    return input.target.kind === "page"
      ? { ...base, kind: "page" as const }
      : {
          ...base,
          kind: "block" as const,
          blockId: input.target.blockId,
          resolvedBlockId: resolved.blockId!,
        };
  };
  while (stack.length > 0) {
    if (inspected >= captureLimits.blocks) {
      truncated = true;
      break;
    }
    const frame = stack[stack.length - 1]!;
    const after = frame.after
      ? sql`AND (rank,block_id) > (${frame.after.rank},${frame.after.id})`
      : sql``;
    // octet_length reads only the record header; a cast would fetch overflow pages.
    // Root-block liveness was resolved in this transaction; deleted is stored after payload.
    const [header] = frame.only
      ? yield* sql<Header>`SELECT block_id,rank,octet_length(payload) AS payload_bytes
          FROM spaces_blocks WHERE block_id=${frame.only} AND page_id=${frame.pageId}`
      : yield* sql<Header>`SELECT block_id,rank,octet_length(payload) AS payload_bytes
          FROM spaces_blocks INDEXED BY spaces_blocks_children
          WHERE page_id=${frame.pageId} AND deleted=0 AND parent_id IS ${frame.parentId} ${after}
          ORDER BY rank,block_id LIMIT 1`;
    if (!header) {
      stack.pop();
      continue;
    }
    inspected++;
    if (
      frame.depth > captureLimits.depth ||
      blocks.size >= SPACE_CONTEXT_LIMITS.maxBlockIds ||
      header.payload_bytes > captureLimits.bytes - inspectedBytes
    ) {
      truncated = true;
      break;
    }
    const [row] =
      yield* sql<BlockStore.BlockRow>`SELECT * FROM spaces_blocks WHERE block_id=${header.block_id}`;
    if (!row) return yield* new C.SpacesUnavailableError({ stage: "storage" });
    inspectedBytes += header.payload_bytes;
    if (frame.only) stack.pop();
    else frame.after = { rank: header.rank, id: header.block_id };
    const value = yield* BlockStore.blockFromRow(row);
    if (blocks.has(value.id)) return yield* new C.SpacesUnavailableError({ stage: "storage" });
    blocks.add(value.id);
    const source = sources.find((source) => source.pageId === frame.pageId)!;
    source.blockIds.push(value.id);
    const database = Option.getOrUndefined(strictDatabase(value));
    const [named] = database
      ? yield* sql<{
          readonly title: string;
        }>`SELECT title FROM spaces_db_databases WHERE database_id=${database.content.databaseId}`
      : [];
    // Agents read database rows through the database tools; the snapshot only names the database.
    const ref = BlockKinds.strictSyncedRefBlock(value);
    const original = ref ? yield* SyncedBlocks.resolveSource(ref.content.sourceBlockId) : undefined;
    const line = database
      ? `[database ${database.content.databaseId} "${clip(named?.title ?? "", 200, 800).text}"]`
      : BlockKinds.strictTabsBlock(value) ||
          BlockKinds.strictSyncedBlock(value) ||
          BlockKinds.strictColumnListBlock(value) ||
          BlockKinds.strictColumnBlock(value)
        ? undefined
        : ref
          ? original?.status === "found"
            ? `[synced from ${clip(original.page.title, 100, 400).text}]`
            : "[synced block unavailable]"
          : (snapshotLine(value) ?? blockText(value));
    const next = clip(
      line === undefined ? text : `${text}${lines > 0 ? "\n" : ""}${line}`,
      SPACE_CONTEXT_LIMITS.maxTextChars,
      SPACE_CONTEXT_LIMITS.maxTextBytes,
    );
    text = next.text;
    if (line !== undefined) lines++;
    if (next.truncated || byteLength(record()) > SPACE_CONTEXT_LIMITS.maxRecordBytes) {
      truncated = true;
      break;
    }
    if (ref && original?.status === "found") {
      const sourceId = ref.content.sourceBlockId;
      if (!blocks.has(sourceId) && !expandedSynced.has(sourceId)) {
        const sourcePage = original.page;
        if (!pages.has(sourcePage.page_id)) {
          if (pages.size >= captureLimits.pages) {
            truncated = true;
            break;
          }
          pages.add(sourcePage.page_id);
          sources.push({
            environmentId: input.environmentId,
            spaceId: sourcePage.space_id,
            pageId: sourcePage.page_id,
            revision: sourcePage.revision,
            blockIds: [],
          });
        }
        expandedSynced.add(sourceId);
        stack.push({
          pageId: sourcePage.page_id,
          parentId: C.SpaceBlockId.make(sourceId),
          after: null,
          depth: frame.depth + 1,
        });
      }
    } else if (value.type === "child_page" && input.includeChildPages) {
      const known = Option.getOrUndefined(knownBlock(value));
      if (!known || !("pageId" in known.content)) continue;
      if (pages.size >= captureLimits.pages) {
        truncated = true;
        break;
      }
      const child = yield* PageStore.read(known.content.pageId);
      if (pages.has(child.page_id))
        return yield* new C.SpacesUnavailableError({ stage: "storage" });
      pages.add(child.page_id);
      sources.push({
        environmentId: input.environmentId,
        spaceId: child.space_id,
        pageId: child.page_id,
        revision: child.revision,
        blockIds: [],
      });
      stack.push({ pageId: child.page_id, parentId: null, after: null, depth: frame.depth + 1 });
    } else if (
      BlockStore.isContainer(value) &&
      !(value.type === "synced_block" && expandedSynced.has(value.id))
    ) {
      stack.push({ pageId: frame.pageId, parentId: value.id, after: null, depth: frame.depth + 1 });
    }
  }
  const rawText = text;
  const markTruncated = () => {
    truncated = true;
    text =
      clip(
        rawText,
        SPACE_CONTEXT_LIMITS.maxTextChars - marker.length,
        SPACE_CONTEXT_LIMITS.maxTextBytes - Buffer.byteLength(marker, "utf8"),
      ).text + marker;
  };
  if (truncated) markTruncated();
  if (byteLength(record()) > SPACE_CONTEXT_LIMITS.maxRecordBytes) {
    markTruncated();
    const points = Array.from(text.slice(0, -marker.length));
    let low = 0;
    let high = points.length;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      text = points.slice(0, mid).join("") + marker;
      if (byteLength(record()) <= SPACE_CONTEXT_LIMITS.maxRecordBytes) low = mid;
      else high = mid - 1;
    }
    text = points.slice(0, low).join("") + marker;
  }
  const result = record();
  result.snapshot.contentHash = `sha256:${NodeCrypto.createHash("sha256")
    .update(serializeSpaceContextSnapshotForHash(result), "utf8")
    .digest("hex")}`;
  const output = { status: "captured" as const, record: result };
  if (!validResult(output)) return yield* new C.SpacesUnavailableError({ stage: "capacity" });
  return output;
});
