import type { Command } from "@tiptap/pm/state";
import type { SpaceBlockId } from "@t2code/contracts/spaces";

import type { SpaceEditorAdapter } from "../adapter";
import { insertContentBlock } from "../tables/insertBlock";

/** Inserts a bookmark holding only `url`; the preview fills in afterwards. */
export function insertBookmark(
  adapter: SpaceEditorAdapter,
  afterId: SpaceBlockId | null,
  url: string,
  onCreated: (id: SpaceBlockId) => void,
): Command {
  return insertContentBlock(adapter, afterId, "bookmark", { url }, { caret: "after", onCreated });
}
