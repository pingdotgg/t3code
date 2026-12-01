import * as Layer from "effect/Layer";

import * as SshLinkedEnvironment from "./SshLinkedEnvironment.ts";

// The decorated service outranks the inner one in the merged output; the inner layer's other
// services (such as the password prompts) stay visible to the rest of the app.
export const layer = <ROut, E, R>(inner: Layer.Layer<ROut, E, R>) =>
  SshLinkedEnvironment.layerDecorated.pipe(Layer.provideMerge(inner));
