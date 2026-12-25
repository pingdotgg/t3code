import { SpaceRowRunTargetMemory, type SpaceAskTarget } from "@t2code/client-runtime/spaces";
import type { EnvironmentId } from "@t2code/contracts/baseSchemas";

import { useLocalStorage } from "~/hooks/useLocalStorage";

const ROW_RUN_TARGET_STORAGE_KEY = "t2:spaces:row-run-target";
const NO_MEMORY: SpaceRowRunTargetMemory = {};

/** The session each environment's row runs went to last, kept on this device and apart from asks. */
export function useSpaceRowRunTargetMemory() {
  const [remembered, setRemembered] = useLocalStorage(
    ROW_RUN_TARGET_STORAGE_KEY,
    NO_MEMORY,
    SpaceRowRunTargetMemory,
  );
  return {
    remembered,
    remember: (environmentId: EnvironmentId, target: SpaceAskTarget) =>
      setRemembered((current) => ({ ...current, [environmentId]: target })),
  };
}
