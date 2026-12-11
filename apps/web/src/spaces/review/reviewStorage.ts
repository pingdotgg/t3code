import {
  SpaceAgentReviewMemory,
  spaceAgentReviewStateFor,
  withSpaceAgentReviewState,
  type SpaceAgentRun,
  type SpaceAgentReviewState,
} from "@t2code/client-runtime/spaces";

import { useLocalStorage } from "~/hooks/useLocalStorage";

const REVIEW_STORAGE_KEY = "t2:spaces:agent-review";
const NO_MEMORY: SpaceAgentReviewMemory = {};

/** What this device kept, rejected and finished for each page's latest agent run. */
export function useSpaceAgentReviewMemory() {
  const [memory, setMemory] = useLocalStorage(
    REVIEW_STORAGE_KEY,
    NO_MEMORY,
    SpaceAgentReviewMemory,
  );
  return {
    memory,
    update: (
      key: string,
      run: Pick<SpaceAgentRun, "key">,
      change: (state: SpaceAgentReviewState) => SpaceAgentReviewState,
    ) =>
      setMemory((current) =>
        withSpaceAgentReviewState(
          current,
          key,
          change(spaceAgentReviewStateFor(current, key, run)),
        ),
      ),
  };
}
