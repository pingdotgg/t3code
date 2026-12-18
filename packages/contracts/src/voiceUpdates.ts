import * as Schema from "effect/Schema";

import { ThreadId, TrimmedNonEmptyString, TurnItemId } from "./baseSchemas.ts";

/** `unset` until the user answers the consent card or flips the chat's toggle. */
export const VoiceThreadState = Schema.Literals(["unset", "on", "off"]);
export type VoiceThreadState = typeof VoiceThreadState.Type;

export const VoiceClientKind = Schema.Literals(["web", "desktop", "ios", "android"]);
export type VoiceClientKind = typeof VoiceClientKind.Type;

export const VOICE_DEVICE_LABEL_MAX_LENGTH = 64;

/** Sent on user interaction only, so the server knows which device the human used last. */
export const VoiceReportActiveInput = Schema.Struct({
  deviceLabel: TrimmedNonEmptyString.check(Schema.isMaxLength(VOICE_DEVICE_LABEL_MAX_LENGTH)),
  clientKind: VoiceClientKind,
});
export type VoiceReportActiveInput = typeof VoiceReportActiveInput.Type;

export const VoiceSubscribeInput = Schema.Struct({});
export type VoiceSubscribeInput = typeof VoiceSubscribeInput.Type;

export const VoiceThreadStateInput = Schema.Struct({ threadId: ThreadId });
export type VoiceThreadStateInput = typeof VoiceThreadStateInput.Type;

export const VoiceThreadStateResult = Schema.Struct({ state: VoiceThreadState });
export type VoiceThreadStateResult = typeof VoiceThreadStateResult.Type;

export const VoiceSetThreadStateInput = Schema.Struct({
  threadId: ThreadId,
  state: Schema.Literals(["on", "off"]),
});
export type VoiceSetThreadStateInput = typeof VoiceSetThreadStateInput.Type;

export const VoiceAnswerConsentInput = Schema.Struct({
  threadId: ThreadId,
  turnItemId: TurnItemId,
  answer: Schema.Literals(["allow", "decline"]),
});
export type VoiceAnswerConsentInput = typeof VoiceAnswerConsentInput.Type;

export const VoiceCannotPlayReason = Schema.Literals([
  "app_in_background",
  "voice_off_on_device",
  "autoplay_blocked",
  "playback_failed",
]);
export type VoiceCannotPlayReason = typeof VoiceCannotPlayReason.Type;

export const VoiceAckInput = Schema.Struct({
  requestId: TrimmedNonEmptyString,
  result: Schema.Union([
    Schema.Struct({ type: Schema.Literal("playing") }),
    Schema.Struct({ type: Schema.Literal("cannot_play"), reason: VoiceCannotPlayReason }),
  ]),
});
export type VoiceAckInput = typeof VoiceAckInput.Type;

/** `speak` is live only: sent to the one chosen connection, never buffered or replayed. */
export const VoiceEvent = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("speak"),
    requestId: TrimmedNonEmptyString,
    threadId: ThreadId,
    message: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("threadStateChanged"),
    threadId: ThreadId,
    state: VoiceThreadState,
  }),
]);
export type VoiceEvent = typeof VoiceEvent.Type;

const VOICE_UPDATES_FAILURE_MESSAGES = {
  load_failed: "Could not load voice updates for this chat.",
  not_found: "This voice request no longer exists.",
  already_answered: "This voice request was already answered.",
  store_failed: "Could not save the voice setting.",
} as const;

export class VoiceUpdatesError extends Schema.TaggedError<VoiceUpdatesError>()(
  "VoiceUpdatesError",
  {
    reason: Schema.Literals(
      Object.keys(VOICE_UPDATES_FAILURE_MESSAGES) as Array<
        keyof typeof VOICE_UPDATES_FAILURE_MESSAGES
      >,
    ),
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    return VOICE_UPDATES_FAILURE_MESSAGES[this.reason];
  }
}
