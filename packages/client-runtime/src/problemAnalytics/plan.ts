// What T3 Code tells Gils Analytics: problems only (gils-studio/t3code#239), so an agent can triage
// and fix them. The Worker `gils-voice` registers this same plan (tools/voice-server/cloud): deploy it
// after every change here, or batches wait in the service's quarantine until it knows the plan.
import { definePlan, event, p } from "@gils/analytics/plan";

export const RAGE_CLICK_TARGETS = ["button", "link", "input", "menu", "row", "other"] as const;
const VOICE_FAILURE_STAGES = ["upload", "processing", "send"] as const;
const VOICE_FAILURE_REASONS = [
  "stalled",
  "unreachable",
  "rejected",
  "access_denied",
  "error",
] as const;
export const RPC_FAILURE_REASONS = ["timeout", "disconnected", "server_error", "rejected"] as const;

export default definePlan({
  app: "t3code",
  consentVersion: 1,
  events: {
    rage_click: event("Three or more clicks or taps on the same control within a second", {
      target: p.oneOf(RAGE_CLICK_TARGETS),
      clicks: p.int(3, 50),
    }),
    voice_done: event("A dictation came back as words", {
      ms: p.ms("from the end of the recording to the words"),
      audio_ms: p.ms("length of the recording"),
      slow: p.bool("took longer than 20 s plus the length of the recording"),
      handed_over: p.bool("another host transcribed it"),
    }),
    voice_no_speech: event("A dictation came back without words", {
      audio_ms: p.ms("length of the recording"),
    }),
    voice_failed: event("A dictation ended as failed; the person sees Retry", {
      stage: p.oneOf(VOICE_FAILURE_STAGES),
      reason: p.oneOf(VOICE_FAILURE_REASONS),
      audio_ms: p.ms("length of the recording"),
    }),
    rpc_failed: event("A request the person started on the T3 server failed", {
      method: p.id("WS method name from WS_METHODS in packages/contracts, in snake_case"),
      reason: p.oneOf(RPC_FAILURE_REASONS),
    }),
  },
  activation: { event: "session_start" },
  funnels: {},
});
