import type { EnvironmentId } from "@t2code/contracts/baseSchemas";
import type { SpaceCapability } from "@t2code/contracts/spaces";
import { useEnvironment } from "../state/environments";

type SpacesFeatures = NonNullable<SpaceCapability["features"]>;
const NO_FEATURES: SpacesFeatures = {};

/** The feature flags the environment's server advertises; empty for an older server. */
export function useSpacesFeatures(environmentId: EnvironmentId | null): SpacesFeatures {
  const capability = useEnvironment(environmentId)?.serverConfig?.environment.capabilities.spaces;
  return capability?.version === 2 ? (capability.features ?? NO_FEATURES) : NO_FEATURES;
}
