import type { VoiceCannotPlayReason } from "@t3tools/contracts";

/**
 * Why a `speak_to_user` call played nothing. The server writes it for the agent in English, and
 * clients read it back from the stored tool result to show their own translated copy.
 */
export type SpeakFailure =
  | { readonly kind: "voice_off" }
  | { readonly kind: "no_answer" }
  | { readonly kind: "child_thread" }
  | { readonly kind: "no_device" }
  | { readonly kind: "device_disconnected"; readonly device: string }
  | { readonly kind: "no_response"; readonly device: string }
  | {
      readonly kind: "cannot_play";
      readonly reason: VoiceCannotPlayReason;
      readonly device: string;
    };

export const VOICE_TEXT_NOTE = "The message is shown as text in the thread.";

const VOICE_OFF = "Voice is off in this chat. Don't ask again; carry on in text.";
const NO_ANSWER = "No answer to the voice request. Carry on in text.";
const CHILD_THREAD =
  "No one is listening in this thread: it is driven by another agent. Tell your parent agent instead.";
const NO_DEVICE = "Not spoken: no device has been active recently.";

const CANNOT_PLAY_TAIL: Record<VoiceCannotPlayReason, string> = {
  app_in_background: "is in the background.",
  voice_off_on_device: "has voice updates turned off.",
  autoplay_blocked: "blocked audio until you interact with the page.",
  playback_failed: "could not play the audio.",
};
const DISCONNECTED_TAIL = "is no longer connected.";
const RECENT_DEVICE = "Not spoken: your most recent device, ";

/** The agent-facing text. Every failure but the child-thread one ends with `VOICE_TEXT_NOTE`. */
export function speakFailureText(failure: SpeakFailure): string {
  switch (failure.kind) {
    case "child_thread":
      return CHILD_THREAD;
    case "voice_off":
      return `${VOICE_OFF} ${VOICE_TEXT_NOTE}`;
    case "no_answer":
      return `${NO_ANSWER} ${VOICE_TEXT_NOTE}`;
    case "no_device":
      return `${NO_DEVICE} ${VOICE_TEXT_NOTE}`;
    case "device_disconnected":
      return `${RECENT_DEVICE}${failure.device}, ${DISCONNECTED_TAIL} ${VOICE_TEXT_NOTE}`;
    case "no_response":
      return `Not spoken: ${failure.device} did not respond. ${VOICE_TEXT_NOTE}`;
    case "cannot_play":
      return `${RECENT_DEVICE}${failure.device}, ${CANNOT_PLAY_TAIL[failure.reason]} ${VOICE_TEXT_NOTE}`;
  }
}

/** Reads a failure back from `speakFailureText`'s output; undefined for any other text. */
export function parseSpeakFailure(text: string): SpeakFailure | undefined {
  const body = text.trim().replace(new RegExp(`\\s*${escape(VOICE_TEXT_NOTE)}$`), "");
  if (body === VOICE_OFF) return { kind: "voice_off" };
  if (body === NO_ANSWER) return { kind: "no_answer" };
  if (body === CHILD_THREAD) return { kind: "child_thread" };
  if (body === NO_DEVICE) return { kind: "no_device" };
  const noResponse = /^Not spoken: (.+) did not respond\.$/.exec(body);
  if (noResponse?.[1] !== undefined) return { kind: "no_response", device: noResponse[1] };
  if (!body.startsWith(RECENT_DEVICE)) return undefined;
  const rest = body.slice(RECENT_DEVICE.length);
  if (rest.endsWith(`, ${DISCONNECTED_TAIL}`)) {
    return {
      kind: "device_disconnected",
      device: rest.slice(0, -(DISCONNECTED_TAIL.length + 2)),
    };
  }
  for (const [reason, tail] of Object.entries(CANNOT_PLAY_TAIL) as Array<
    [VoiceCannotPlayReason, string]
  >) {
    if (rest.endsWith(`, ${tail}`)) {
      return { kind: "cannot_play", reason, device: rest.slice(0, -(tail.length + 2)) };
    }
  }
  return undefined;
}

const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
