import type { TANDEM_CALL_SAMPLE_RATE } from "@t3tools/contracts/tandemCall";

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
    }
  | { readonly type: "hush" }
  | { readonly type: "chime"; readonly which: "start" | "end" };

export type TandemVoiceFailure = "blocked" | "missing" | "failed";

export type TandemVoiceMessage =
  | { readonly type: "audio"; readonly turn: number; readonly pcm: Uint8Array }
  | { readonly type: "failed"; readonly turn: number; readonly why: TandemVoiceFailure };
