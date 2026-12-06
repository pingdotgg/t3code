import type { RunId } from "@t3tools/contracts";
import type { StreamingConfig } from "react-native-enriched-markdown";

const SMOOTH_STREAMING_CONFIG: StreamingConfig = {
  smooth: true,
  animation: { type: "fade", duration: 180 },
  codeBlockMode: "progressive",
  tableMode: "progressive",
  mediaMode: "progressive",
};

const REDUCED_MOTION_STREAMING_CONFIG: StreamingConfig = {
  smooth: false,
  animation: "none",
  codeBlockMode: "progressive",
  tableMode: "progressive",
  mediaMode: "progressive",
};

/**
 * Keep `streamingConfig` stable even as `streaming` flips from true to false:
 * `StreamingPacer` requires `smooth: true` on the closing tick to drain buffered words smoothly.
 */
export function resolveMarkdownStreamingConfig(reduceMotion: boolean): StreamingConfig {
  return reduceMotion ? REDUCED_MOTION_STREAMING_CONFIG : SMOOTH_STREAMING_CONFIG;
}

export function isStreamingMarkdownBlock(
  streaming: boolean | undefined,
  index: number,
  count: number,
): boolean {
  return streaming === true && count > 0 && index === count - 1;
}

export function isAssistantMessageStreaming(
  message: { readonly streaming: boolean; readonly runId: RunId | null },
  unsettledTurnId: RunId | null,
): boolean {
  return message.streaming && (message.runId === null || message.runId === unsettledTurnId);
}
