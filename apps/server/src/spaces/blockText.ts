import * as C from "@t2code/contracts/spaces";
import * as Schema from "effect/Schema";

const known = Schema.is(C.SpaceKnownBlock);
const decodeKnown = Schema.decodeUnknownSync(C.SpaceKnownBlock);
const isTabPane = Schema.is(C.SpaceTabPaneBlock);
const isTable = Schema.is(C.SpaceTableBlock);
const isBookmark = Schema.is(C.SpaceBookmarkBlock);
const isToc = Schema.is(C.SpaceTableOfContentsBlock);

/** The text a block contributes to search; undefined when it has none (its index entry is cleared). */
export function searchText(block: C.SpaceBlock): string | undefined {
  if (block.type === "tab_pane" && isTabPane(block)) return block.content.title;
  if (block.type === "table" && isTable(block)) return C.spaceTableText(block.content);
  if (block.type === "bookmark" && isBookmark(block)) {
    const { title, description, url } = block.content;
    return [title, description, url].filter((part) => part !== undefined).join("\n");
  }
  if (!known(block)) return undefined;
  const content = decodeKnown(block).content;
  if ("runs" in content) return content.runs.map((run) => run.text).join("");
  if ("text" in content) return content.text;
  if ("caption" in content) return content.caption?.map((run) => run.text).join("");
  return undefined;
}

const oneLine = (text: string) => text.replace(/\s+/gu, " ").replace(/[[\]]/gu, "\\$&").trim();

/** The context line of a table, table of contents or bookmark; undefined for every other kind. */
export function snapshotLine(block: C.SpaceBlock): string | undefined {
  if (block.type === "table" && isTable(block)) return C.spaceTableMarkdown(block.content);
  if (block.type === "table_of_contents" && isToc(block)) return "[Table of contents]";
  if (block.type === "bookmark" && isBookmark(block)) {
    const { title, description, url } = block.content;
    const link = `[Bookmark: ${oneLine(title ?? url)}](${url})`;
    return description === undefined ? link : `${link} - ${oneLine(description)}`;
  }
  return undefined;
}
