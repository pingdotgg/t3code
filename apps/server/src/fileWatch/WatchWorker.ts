import * as NodeServices from "@effect/platform-node/NodeServices";

/** The platform services the server runs on, `FileSystem.watch` included. */
export const layerNodeServices = NodeServices.layer;
