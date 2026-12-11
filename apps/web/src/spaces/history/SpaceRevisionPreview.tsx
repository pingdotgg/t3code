import { useState } from "react";
import type { SpaceBlock, SpacePageId } from "@t2code/contracts/spaces";

import { staticAdapter } from "~/components/sharedPage/staticAdapter";
import { cn } from "~/lib/utils";
import { SpaceEditor } from "../SpaceEditor";
import { spaceHistoryPreviewBlocks } from "./previewBlocks";

/** Blocks of an earlier version, read only. Give it a key that changes with the blocks. */
export function SpaceRevisionPreview({
  pageId,
  blocks,
  muted = false,
}: {
  readonly pageId: SpacePageId;
  readonly blocks: readonly SpaceBlock[];
  readonly muted?: boolean;
}) {
  const [adapter] = useState(() =>
    staticAdapter(pageId, { revision: 0, blocks: spaceHistoryPreviewBlocks(blocks) }),
  );
  return (
    <div className={cn("min-w-0", muted && "opacity-60")}>
      <SpaceEditor embedded adapter={adapter} editable={false} />
    </div>
  );
}
