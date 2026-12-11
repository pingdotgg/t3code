import { T } from "gt-react";
import type { SpaceAgentReviewItem } from "@t2code/client-runtime/spaces";
import type { SpacePageId } from "@t2code/contracts/spaces";

import { SpaceRevisionPreview } from "../history/SpaceRevisionPreview";

/** One change shown in full: the block as it was before the agent, then as the agent left it. */
export function SpaceAgentReviewPane({
  pageId,
  item,
}: {
  readonly pageId: SpacePageId;
  readonly item: SpaceAgentReviewItem;
}) {
  const { before, after, blockId } = item.change;
  return (
    <div className="flex min-w-0 flex-col gap-4">
      {before === null ? null : (
        <section className="flex flex-col gap-1" aria-labelledby="agent-review-before">
          <h3 id="agent-review-before" className="text-xs font-medium text-muted-foreground">
            <T>Before</T>
          </h3>
          <SpaceRevisionPreview key={`before:${blockId}`} pageId={pageId} blocks={[before]} muted />
        </section>
      )}
      {after === null ? null : (
        <section className="flex flex-col gap-1" aria-labelledby="agent-review-after">
          <h3 id="agent-review-after" className="text-xs font-medium text-muted-foreground">
            <T>After</T>
          </h3>
          <SpaceRevisionPreview key={`after:${blockId}`} pageId={pageId} blocks={[after]} />
        </section>
      )}
    </div>
  );
}
