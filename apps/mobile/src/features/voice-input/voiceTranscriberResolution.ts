import { msg } from "gt-react-native";
import { Platform } from "react-native";

import {
  VoiceTranscriptionError,
  throwIfVoiceTranscriptionAborted,
  type VoiceTranscriber,
} from "@t3tools/client-runtime/voice-input";
import { m } from "../../i18n/messages";
import type { ParakeetState } from "../../native/parakeet";
import type { DeviceVoiceMethod } from "./deviceVoiceMethod";

/** Why a chosen environment can't transcribe right now. */
export type VoiceRouteProblem =
  | { readonly kind: "unpaired" }
  | { readonly kind: "disconnected"; readonly label: string }
  | { readonly kind: "unable"; readonly label: string };

export type VoiceRoute =
  | { readonly transcriber: VoiceTranscriber }
  | { readonly problem: VoiceRouteProblem };

/** Each source waits for what it reads to load, so a tap at launch never picks a stale default. */
export type VoiceTranscriberSources = {
  /** The chosen environment, or null for this device. */
  readonly route: (signal: AbortSignal) => Promise<VoiceRoute | null>;
  readonly deviceMethod: (signal: AbortSignal) => Promise<DeviceVoiceMethod>;
  /** Null where the platform has no Parakeet. */
  readonly parakeet: () => ParakeetState | null;
  readonly parakeetTranscriber: () => VoiceTranscriber | null;
  readonly systemTranscriber: (signal: AbortSignal) => Promise<VoiceTranscriber | null>;
};

function unavailable(message: string): VoiceTranscriptionError {
  return new VoiceTranscriptionError({ code: "unavailable", message });
}

// Short enough for the floating dictation control's single line.
function routeMessage(problem: VoiceRouteProblem): string {
  switch (problem.kind) {
    case "unpaired":
      return m(msg("Your voice environment is no longer paired. See Settings → Voice."));
    case "disconnected":
      return m(msg`${{ environment: problem.label }} isn't connected. See Settings → Voice.`);
    case "unable":
      return m(
        msg`${{ environment: problem.label }} can't transcribe right now. See Settings → Voice.`,
      );
  }
}

/** Apple Speech needs iOS 26; on a newer system it can still be missing on unsupported hardware. */
export function appleSpeechNeedsNewerSystem(): boolean {
  return Platform.OS === "ios" && Number.parseInt(String(Platform.Version), 10) < 26;
}

function deviceMessage(parakeet: ParakeetState | null): string {
  if (Platform.OS !== "ios" || !parakeet || parakeet.status === "unsupported")
    return m(msg("This device can't transcribe speech. See Settings → Voice."));
  const ready = parakeet.status === "ready";
  if (appleSpeechNeedsNewerSystem())
    return ready
      ? m(msg("Apple Speech needs iOS 26. Choose Parakeet in Settings → Voice."))
      : m(msg("Apple Speech needs iOS 26. Download Parakeet in Settings → Voice."));
  return ready
    ? m(msg("Apple Speech isn't available here. Choose Parakeet in Settings → Voice."))
    : m(msg("Apple Speech isn't available here. Download Parakeet in Settings → Voice."));
}

/**
 * The transcriber a tap should use, or a reason it can't run. Never falls back from a chosen
 * environment or from Parakeet to another engine (D1, A19).
 */
export async function resolveVoiceTranscriber(
  sources: VoiceTranscriberSources,
  signal: AbortSignal,
): Promise<VoiceTranscriber> {
  const route = await sources.route(signal);
  throwIfVoiceTranscriptionAborted(signal);
  if (route) {
    if ("transcriber" in route) return route.transcriber;
    throw unavailable(routeMessage(route.problem));
  }

  const method = await sources.deviceMethod(signal);
  throwIfVoiceTranscriptionAborted(signal);
  const parakeet = sources.parakeet();
  if (method === "parakeet" && parakeet) {
    const transcriber = parakeet.status === "ready" ? sources.parakeetTranscriber() : null;
    if (transcriber) return transcriber;
    throw unavailable(
      parakeet.status === "unsupported"
        ? m(msg("Parakeet needs a newer device. See Settings → Voice."))
        : m(msg("Download Parakeet in Settings → Voice.")),
    );
  }

  const system = await sources.systemTranscriber(signal);
  throwIfVoiceTranscriptionAborted(signal);
  if (system) return system;
  throw unavailable(deviceMessage(parakeet));
}
