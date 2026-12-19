/**
 * Every way data leaves gils-voice, with what goes where. The Worker makes no `fetch` of its own:
 * it reaches the outside only through these bindings, and test/access.test.ts fails on a fetch call
 * anywhere in src/ or on a binding used outside the file named here.
 */
export const OUTBOUND = [
  {
    binding: "AI",
    file: "src/index.ts",
    to: "Cloudflare Workers AI, @cf/openai/whisper-large-v3-turbo",
    sends: "a recording's audio, its language and the shared vocabulary prompt; nothing kept",
  },
  {
    binding: "ANALYTICS",
    file: "src/index.ts",
    to: "Gils Analytics (service gils-analytics, entrypoint AnalyticsIngest)",
    sends: "T3 Code problem events a host forwards, checked against the plan in src/analytics.ts",
  },
] as const;
