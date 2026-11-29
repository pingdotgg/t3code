import { describeSignInCardWindow } from "@t3tools/client-runtime/state/bot-platform";
import type { BotSignInCard } from "@t3tools/contracts";

/** `retry` covers cancelled, failed and expired cards: only Try again moves them on. */
export type BotSignInPhase = "idle" | "waiting" | "connected" | "retry";

export function botSignInPhase(card: BotSignInCard | null, nowMs: number): BotSignInPhase {
  if (card === null) return "idle";
  if (card.state === "connected") return "connected";
  return describeSignInCardWindow(card, nowMs).actionable ? "waiting" : "retry";
}

/**
 * The address the browser landed on. On a phone the server's `127.0.0.1` callback rarely loads,
 * so people copy it from the address bar, often with stray whitespace or a trailing newline.
 */
export function pastedCallbackUrl(text: string): string | null {
  const trimmed = text.trim();
  return trimmed.length === 0 ? null : trimmed;
}
