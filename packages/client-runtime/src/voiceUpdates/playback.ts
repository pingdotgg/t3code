import { type VoiceAckInput, VoiceCannotPlayReason } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

/** Thrown by a platform's `start` when it could not begin playing. */
export class VoicePlaybackRefused extends Schema.TaggedError<VoicePlaybackRefused>()(
  "VoicePlaybackRefused",
  { reason: VoiceCannotPlayReason },
) {}

const isPlaybackRefused = Schema.is(VoicePlaybackRefused);

export interface VoicePlaybackHost {
  /** A reason nothing may play right now (hidden page, background app, setting off), or null. */
  readonly refusal: () => VoiceCannotPlayReason | null;
  /** Resolves once audio has started, not when it ends; rejects with `VoicePlaybackRefused`. */
  readonly start: (message: string) => Promise<void>;
}

/**
 * Plays each live `speak` request at most once. A request seen again, such as one a reconnect
 * delivers twice, is dropped without an answer: the first one already answered.
 */
export function createVoicePlayback(host: VoicePlaybackHost) {
  const seen = new Set<string>();
  return async (request: {
    readonly requestId: string;
    readonly message: string;
  }): Promise<VoiceAckInput["result"] | null> => {
    if (seen.has(request.requestId)) return null;
    seen.add(request.requestId);
    const refusal = host.refusal();
    if (refusal !== null) return { type: "cannot_play", reason: refusal };
    try {
      await host.start(request.message);
      return { type: "playing" };
    } catch (error) {
      return {
        type: "cannot_play",
        reason: isPlaybackRefused(error) ? error.reason : "playback_failed",
      };
    }
  };
}
