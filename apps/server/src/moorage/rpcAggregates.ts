import { WS_METHODS } from "@t3tools/contracts";

/** The label Moorage Next's own calls have in traces and metrics. */
export const MOORAGE_RPC_AGGREGATES = {
  [WS_METHODS.moorageArtifactsList]: "moorage",
  [WS_METHODS.moorageArtifactsGet]: "moorage",
  [WS_METHODS.moorageArtifactsSubscribe]: "moorage",
  [WS_METHODS.moorageArtifactsAddFile]: "moorage",
  [WS_METHODS.moorageArtifactsAddNote]: "moorage",
  [WS_METHODS.moorageArtifactsAddNotePicture]: "moorage",
  [WS_METHODS.moorageArtifactsUpdate]: "moorage",
  [WS_METHODS.moorageArtifactsRemove]: "moorage",
  [WS_METHODS.moorageArtifactsBringBack]: "moorage",
  [WS_METHODS.moorageArtifactsEmptyBin]: "moorage",
} as const;
