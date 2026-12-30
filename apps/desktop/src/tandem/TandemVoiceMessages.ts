import type { TANDEM_CALL_SAMPLE_RATE } from "@t3tools/contracts/tandemCall";
import type { TandemReplyOver } from "@t3tools/contracts/tandemSession";

/** From the main process to the page that has the microphone and the speaker. */
export type TandemVoiceUpdate =
  | {
      readonly type: "capture";
      /** Null stops it. */
      readonly turn: number | null;
      readonly rate: typeof TANDEM_CALL_SAMPLE_RATE;
    }
  /** 16-bit mono PCM; `first` cuts off the reply before it. */
  | {
      readonly type: "play";
      readonly pcm: Uint8Array;
      readonly rate: number;
      readonly first: boolean;
      /** Names the reply for `reply-end` and `reply-over`. */
      readonly reply?: number | undefined;
    }
  /** Nothing more of this reply comes; `cut` also silences it. */
  | { readonly type: "reply-end"; readonly reply: number; readonly cut: boolean }
  | { readonly type: "hush"; readonly by: NonNullable<TandemReplyOver["cut"]> }
  | { readonly type: "chime"; readonly which: "start" | "end" };

export type TandemVoiceFailure = "blocked" | "missing" | "failed";

export type TandemVoiceMessage =
  | { readonly type: "audio"; readonly turn: number; readonly pcm: Uint8Array }
  | {
      readonly type: "reply-over";
      /** Absent: the user talked while there was no reply. */
      readonly reply?: number | undefined;
      readonly cut?: TandemReplyOver["cut"];
    }
  | { readonly type: "failed"; readonly turn: number; readonly why: TandemVoiceFailure };
