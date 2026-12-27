// Adapted from Synara (https://github.com/Emanuele-web04/synara), MIT License. Copyright (c) 2026 Emanuele Di Pietro
import type { WatchGate, WatchGateState } from "@t3tools/contracts/scheduledTask";
import { msg } from "gt-i18n";

export const gateKinds = ["none", "pr-checks", "branch-head", "url"] as const;
export type GateDraft = { kind: (typeof gateKinds)[number]; target: string; cap: string };
export const gateLabels = {
  none: msg("None"),
  "pr-checks": msg("PR checks"),
  "branch-head": msg("Branch"),
  url: msg("URL"),
};
export const gateHint = {
  none: "",
  "pr-checks": "owner/repo#123",
  "branch-head": "main · origin:main",
  url: "https://example.com/status",
};
export const gateDraft = (gate?: WatchGate): GateDraft => ({
  kind: gate?.kind ?? "none",
  target: gate?.target ?? "",
  cap: String(gate?.dailyWakeCap ?? 4),
});
export function gateInput(draft: GateDraft, mode: string): WatchGate | null | undefined {
  if (mode === "once" || mode === "webhook" || draft.kind === "none") return null;
  const dailyWakeCap = Number(draft.cap);
  if (
    !draft.target.trim() ||
    !Number.isInteger(dailyWakeCap) ||
    dailyWakeCap < 1 ||
    dailyWakeCap > 1440
  )
    return undefined;
  return { kind: draft.kind, target: draft.target.trim(), dailyWakeCap };
}

const resultLabels = {
  baseline: msg("Baseline recorded"),
  unchanged: msg("Unchanged"),
  changed: msg("Changed"),
  capped: msg("Daily limit reached"),
  error: msg("Probe failed"),
};
export function gateStatus(state: WatchGateState | undefined) {
  if (!state) return msg("The first check records a baseline. Only changes wake the agent.");
  const result = resultLabels[state.result];
  return msg`${{ result }} · ${{ checkedAt: state.checkedAt }} · Baseline ${{ baseline: state.baseline ?? "…" }} · Last value ${{ observed: state.observed ?? "…" }} · Wakes today ${{ wakes: state.wakesOnDay }} · Consecutive errors ${{ errors: state.consecutiveErrors }}`;
}
