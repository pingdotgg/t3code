import { T } from "gt-react";
import {
  spaceAgentReviewKey,
  spaceAgentReviewStateFor,
  spaceAgentRun,
} from "@t2code/client-runtime/spaces";
import type { EnvironmentId } from "@t2code/contracts/baseSchemas";
import type { SpacePageId } from "@t2code/contracts/spaces";

import { Button } from "~/components/ui/button";
import { useEnvironmentQueryData } from "~/state/query";
import { spacesEnvironment } from "~/state/spaces";
import { useSpacesFeatures } from "../pageActions";
import { agentReviewSupported, openSpaceAgentReview } from "./reviewState";
import { useSpaceAgentReviewMemory } from "./reviewStorage";

/** Offers the review of the page's latest agent run until this device has dealt with every change. */
export function SpaceAgentReviewButton({
  environmentId,
  pageId,
}: {
  readonly environmentId: EnvironmentId;
  readonly pageId: SpacePageId;
}) {
  const supported = agentReviewSupported(useSpacesFeatures(environmentId));
  const revisions = useEnvironmentQueryData(
    supported
      ? spacesEnvironment.pageRevisions({ environmentId, input: { environmentId, pageId } })
      : null,
  );
  const { memory } = useSpaceAgentReviewMemory();
  const run = revisions === null ? null : spaceAgentRun(revisions);
  if (run === null) return null;
  if (spaceAgentReviewStateFor(memory, spaceAgentReviewKey(environmentId, pageId), run).done)
    return null;
  return (
    <Button
      variant="ghost"
      size="xs"
      onClick={() => openSpaceAgentReview({ environmentId, pageId })}
    >
      <T>Review changes</T>
    </Button>
  );
}
