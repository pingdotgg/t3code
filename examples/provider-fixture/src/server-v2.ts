import { providerPlugin as firstRelease } from "./server.ts";

/** A valid second Node release lets the packaged check exercise an actual cross-side mismatch. */
export const providerPlugin = { ...firstRelease, releaseId: "fixture-v2" };
