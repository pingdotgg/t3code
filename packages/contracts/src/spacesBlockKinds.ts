import * as Schema from "effect/Schema";

import { PositiveInt } from "./baseSchemas.ts";
import {
  SpaceBlockId,
  SpacePageIcon,
  SpaceRichText,
  StableId,
  spaceBlockBase,
} from "./spacesCore.ts";

// Decode the envelope without routing future payloads through a lossy known-type union.
export const SpaceBlock = Schema.StructWithRest(
  Schema.Struct({
    ...spaceBlockBase,
    type: StableId,
    version: PositiveInt,
    content: Schema.Json,
  }),
  [Schema.Record(Schema.String, Schema.Json)],
);
export type SpaceBlock = typeof SpaceBlock.Type;

export const SPACE_TAB_TITLE_MAX_LENGTH = 100;

/** Not part of SpaceKnownBlock: older clients see an unknown block and retain it. */
export const SpaceTabsBlock = Schema.Struct({
  ...spaceBlockBase,
  type: Schema.Literal("tabs"),
  content: Schema.Struct({}),
});
export type SpaceTabsBlock = typeof SpaceTabsBlock.Type;

export const SpaceTabPaneBlock = Schema.Struct({
  ...spaceBlockBase,
  type: Schema.Literal("tab_pane"),
  content: Schema.Struct({
    title: Schema.String.check(Schema.isMaxLength(SPACE_TAB_TITLE_MAX_LENGTH)),
    icon: Schema.optionalKey(SpacePageIcon),
  }),
});
export type SpaceTabPaneBlock = typeof SpaceTabPaneBlock.Type;

/** The original of a synced block; its children live on this page. */
export const SpaceSyncedBlock = Schema.Struct({
  ...spaceBlockBase,
  type: Schema.Literal("synced_block"),
  content: Schema.Struct({}),
});
export type SpaceSyncedBlock = typeof SpaceSyncedBlock.Type;

/** A copy of a synced_block elsewhere in the environment; it has no content of its own. */
export const SpaceSyncedRefBlock = Schema.Struct({
  ...spaceBlockBase,
  type: Schema.Literal("synced_ref"),
  content: Schema.Struct({ sourceBlockId: SpaceBlockId }),
});
export type SpaceSyncedRefBlock = typeof SpaceSyncedRefBlock.Type;

export const SPACE_TABLE_MAX_COLUMNS = 20;
export const SPACE_TABLE_MAX_ROWS = 100;
export const SPACE_COLUMNS_MAX = 5;
export const SPACE_BOOKMARK_LIMITS = {
  maxUrlChars: 2048,
  maxTitleChars: 300,
  maxDescriptionChars: 500,
  maxSiteNameChars: 100,
} as const;

/** Whether `url` parses and uses http: or https:. */
export function isSpaceBookmarkUrl(url: string): boolean {
  try {
    const { protocol } = new URL(url);
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}

/** The longest prefix of at most `max` UTF-16 units that does not end inside a surrogate pair. */
export function clipUtf16(text: string, max: number): string {
  if (text.length <= max) return text;
  const high = text.charCodeAt(max - 1);
  return text.slice(0, max > 0 && high >= 0xd800 && high <= 0xdbff ? max - 1 : max);
}

const bookmarkText = (max: number) =>
  Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(max));
/** Preview fields shared by the stored bookmark block and the preview result. */
export const spaceBookmarkPreviewFields = {
  title: Schema.optionalKey(bookmarkText(SPACE_BOOKMARK_LIMITS.maxTitleChars)),
  description: Schema.optionalKey(bookmarkText(SPACE_BOOKMARK_LIMITS.maxDescriptionChars)),
  siteName: Schema.optionalKey(bookmarkText(SPACE_BOOKMARK_LIMITS.maxSiteNameChars)),
};

/** Not part of SpaceKnownBlock. Empty-content kinds refuse unknown content keys by hand, like synced_block. */
export const SpaceTableOfContentsBlock = Schema.Struct({
  ...spaceBlockBase,
  type: Schema.Literal("table_of_contents"),
  content: Schema.Struct({}),
});
export type SpaceTableOfContentsBlock = typeof SpaceTableOfContentsBlock.Type;

export const SpaceTableBlock = Schema.Struct({
  ...spaceBlockBase,
  type: Schema.Literal("table"),
  content: Schema.Struct({
    headerRow: Schema.Boolean,
    rows: Schema.Array(
      Schema.Array(SpaceRichText).check(
        Schema.isMinLength(1),
        Schema.isMaxLength(SPACE_TABLE_MAX_COLUMNS),
      ),
    ).check(Schema.isMinLength(1), Schema.isMaxLength(SPACE_TABLE_MAX_ROWS)),
  }).check(
    Schema.makeFilter(
      (content) =>
        content.rows.every((row) => row.length === content.rows[0]?.length) ||
        "Every table row needs the same number of cells.",
    ),
  ),
});
export type SpaceTableBlock = typeof SpaceTableBlock.Type;

export const SpaceColumnListBlock = Schema.Struct({
  ...spaceBlockBase,
  type: Schema.Literal("column_list"),
  content: Schema.Struct({}),
});
export type SpaceColumnListBlock = typeof SpaceColumnListBlock.Type;

export const SpaceColumnBlock = Schema.Struct({
  ...spaceBlockBase,
  type: Schema.Literal("column"),
  content: Schema.Struct({}),
});
export type SpaceColumnBlock = typeof SpaceColumnBlock.Type;

export const SpaceBookmarkBlock = Schema.Struct({
  ...spaceBlockBase,
  type: Schema.Literal("bookmark"),
  content: Schema.Struct({
    url: Schema.String.check(
      Schema.isMaxLength(SPACE_BOOKMARK_LIMITS.maxUrlChars),
      Schema.makeFilter((url) => isSpaceBookmarkUrl(url) || "Use an http or https address."),
    ),
    ...spaceBookmarkPreviewFields,
  }),
});
export type SpaceBookmarkBlock = typeof SpaceBookmarkBlock.Type;

type SpaceTableContent = SpaceTableBlock["content"];

/** Plain text of a cell. */
const runsText = (runs: SpaceRichText) => runs.map((run) => run.text).join("");

/** Cells joined by a space, rows by a line break. */
export function spaceTableText(content: SpaceTableContent): string {
  return content.rows.map((row) => row.map(runsText).join(" ")).join("\n");
}

/** A GFM table; the first row is always the header line. `cell` renders one cell's runs (default: plain text). */
export function spaceTableMarkdown(
  content: SpaceTableContent,
  cell: (runs: SpaceRichText) => string = runsText,
): string {
  const line = (row: SpaceTableContent["rows"][number]) =>
    `| ${row
      .map((runs) => cell(runs).replace(/\|/g, "\\|").replace(/\r?\n/g, "<br>"))
      .join(" | ")} |`;
  const [header, ...body] = content.rows;
  if (header === undefined) return "";
  const rule = `| ${header.map(() => "---").join(" | ")} |`;
  return [line(header), rule, ...body.map(line)].join("\n");
}

export const SPACE_LIST_CONTAINER_TYPES = [
  "bulleted_item",
  "numbered_item",
  "todo_item",
  "toggle",
] as const;

const EXTENSION_CONTAINER_TYPES: readonly string[] = [
  "tabs",
  "tab_pane",
  "synced_block",
  "column_list",
  "column",
];

/** Types that may have child blocks. */
export function spaceHoldsChildren(type: string): boolean {
  return (
    EXTENSION_CONTAINER_TYPES.includes(type) ||
    SPACE_LIST_CONTAINER_TYPES.some((container) => container === type)
  );
}

const SYNCED_FORBIDDEN_TYPES: readonly string[] = [
  "synced_block",
  "synced_ref",
  "tabs",
  "tab_pane",
  "column_list",
  "column",
  "table_of_contents",
  "database",
  "child_page",
];

/** Whether a block of this type may sit anywhere inside a synced_block. */
export const spaceAllowedInSynced = (type: string) => !SYNCED_FORBIDDEN_TYPES.includes(type);

/** Whether moved blocks (depth 1 = the roots being placed) fit under `ancestorTypes`, nearest first. */
export function spaceMovesAllowed(
  moved: readonly { readonly depth: number; readonly type: string }[],
  ancestorTypes: readonly string[],
): boolean {
  const synced = ancestorTypes.includes("synced_block");
  const inColumn = ancestorTypes.includes("column");
  return moved.every(({ depth, type }) =>
    depth === 1
      ? spaceNestingAllowed(type, ancestorTypes)
      : (!synced || spaceAllowedInSynced(type)) && (!inColumn || type !== "column_list"),
  );
}

/** Whether a block of `childType` may sit under ancestors listed nearest first; [] is the page root. */
export function spaceNestingAllowed(childType: string, ancestorTypes: readonly string[]): boolean {
  const parent = ancestorTypes[0];
  if (parent !== undefined && !spaceHoldsChildren(parent)) return false;
  // Inside a synced block, at any depth, no kind that could nest or cycle back.
  if (ancestorTypes.includes("synced_block") && !spaceAllowedInSynced(childType)) return false;
  if (childType === "tab_pane") return parent === "tabs";
  if (childType === "column") return parent === "column_list";
  if (parent === "tabs" || parent === "column_list") return false;
  return childType !== "column_list" || !ancestorTypes.includes("column");
}
