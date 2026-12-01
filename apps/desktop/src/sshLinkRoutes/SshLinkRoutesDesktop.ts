import * as Layer from "effect/Layer";

import * as SshLinkedEnvironment from "./SshLinkedEnvironment.ts";
import * as SshLinkRoutesPublisher from "./SshLinkRoutesPublisher.ts";

// The decorated service outranks the inner one in the merged output; the inner layer's other
// services (such as the password prompts) stay visible to the rest of the app.
export const layer = <ROut, E, R>(inner: Layer.Layer<ROut, E, R>) =>
  SshLinkRoutesPublisher.layer.pipe(
    Layer.provideMerge(SshLinkedEnvironment.layerDecorated),
    Layer.provideMerge(inner),
  );
