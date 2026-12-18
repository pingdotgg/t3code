import { threadContextStateV1Identity } from "./identity.ts";
import { createThreadContextFeature } from "./serverFeature.ts";
import { threadContextStateV1 } from "./state.ts";

export const { featurePlugin, runtimeIdentity } = createThreadContextFeature(
  threadContextStateV1Identity,
  threadContextStateV1,
);
