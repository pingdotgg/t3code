export const threadContextIdentity = {
  pluginId: "t3/thread-context",
  releaseId: "thread-context-state-v2",
  hostApiVersion: "1",
} as const;

export const threadContextStateV1Identity = {
  ...threadContextIdentity,
  releaseId: "thread-context-state-v1",
} as const;
