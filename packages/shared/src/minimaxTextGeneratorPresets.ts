/** MiniMax API keys are regional; keep each generator pointed at its own API. */
export const minimaxTextGeneratorPresets = [
  {
    id: "minimax-global",
    label: "MiniMax (Global)",
    kind: "openaiCompatible",
    baseUrl: "https://api.minimax.io/v1",
  },
  {
    id: "minimax-cn",
    label: "MiniMax (China)",
    kind: "openaiCompatible",
    baseUrl: "https://api.minimax.cn/v1",
  },
] as const;
