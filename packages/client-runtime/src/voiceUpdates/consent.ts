import { mFallback, msg } from "gt-i18n";
import type { M } from "gt-i18n";
import { type OrchestrationV2TurnItem, VoiceUpdatesError } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

export type VoiceConsentItem = Extract<
  OrchestrationV2TurnItem,
  { readonly type: "voice_consent_request" }
>;

export type VoiceConsentDisplay =
  | { readonly kind: "pending" }
  /** Inherited by a fork: only the thread that asked can answer it. */
  | { readonly kind: "pending-elsewhere"; readonly label: string }
  | {
      readonly kind: "answered";
      readonly outcome: "allowed" | "not-allowed";
      readonly label: string;
    };

export function voiceConsentDisplay(
  item: Pick<VoiceConsentItem, "voiceStatus">,
  visibility: "local" | "inherited" | "synthetic",
  resolve: M = mFallback,
): VoiceConsentDisplay {
  switch (item.voiceStatus) {
    case "pending":
      return visibility === "local"
        ? { kind: "pending" }
        : { kind: "pending-elsewhere", label: resolve(msg("Waiting in the original thread")) };
    case "allowed":
      return { kind: "answered", outcome: "allowed", label: resolve(msg("Voice updates allowed")) };
    case "declined":
      return {
        kind: "answered",
        outcome: "not-allowed",
        label: resolve(msg("Voice updates off in this chat")),
      };
    case "cancelled":
    case "timed_out":
      return {
        kind: "answered",
        outcome: "not-allowed",
        label: resolve(msg("Voice request closed without an answer")),
      };
  }
}

const isVoiceUpdatesError = Schema.is(VoiceUpdatesError);

export function voiceConsentFailureMessage(failure: unknown, resolve: M = mFallback): string {
  switch (isVoiceUpdatesError(failure) ? failure.reason : undefined) {
    case "already_answered":
      return resolve(msg("This voice request was already answered."));
    case "not_found":
      return resolve(msg("This voice request no longer exists."));
    default:
      return resolve(msg("Could not save the answer. Try again."));
  }
}
