import { SpaceAskTargetMemory, type SpaceAskTarget } from "@t2code/client-runtime/spaces";
import type { EnvironmentId } from "@t2code/contracts/baseSchemas";

import { useLocalStorage } from "~/hooks/useLocalStorage";

const ASK_TARGET_STORAGE_KEY = "t2:spaces:ask-target";
const NO_MEMORY: SpaceAskTargetMemory = {};

/** The session each environment's asks went to last, kept on this device. */
export function useSpaceAskTargetMemory() {
  const [remembered, setRemembered] = useLocalStorage(
    ASK_TARGET_STORAGE_KEY,
    NO_MEMORY,
    SpaceAskTargetMemory,
  );
  return {
    remembered,
    remember: (environmentId: EnvironmentId, target: SpaceAskTarget) =>
      setRemembered((current) => ({ ...current, [environmentId]: target })),
  };
}
