import { threadContextIdentity } from "./identity.ts";
import { createThreadContextFeature } from "./serverFeature.ts";
import { threadContextState } from "./state.ts";

export const { featurePlugin, runtimeIdentity } = createThreadContextFeature(
  threadContextIdentity,
  threadContextState,
);
