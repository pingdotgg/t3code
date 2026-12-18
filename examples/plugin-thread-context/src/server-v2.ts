import { featurePlugin as original, runtimeIdentity } from "./server.ts";

// A real second release lets the packaged proof distinguish mismatch from a missing server.
export const featurePlugin = { ...original, releaseId: "thread-context-v2" };
export { runtimeIdentity };
