import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type * as Stream from "effect/Stream";

export class ProviderVoiceTranscriptionError extends Schema.TaggedError<ProviderVoiceTranscriptionError>()(
  "ProviderVoiceTranscriptionError",
  {
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export type ProviderVoiceTranscriptionEvent =
  | { readonly type: "delta"; readonly text: string }
  | { readonly type: "error"; readonly message: string }
  | { readonly type: "finished"; readonly text: string };

export interface ProviderVoiceTranscriptionStream {
  /** Ordered append-only deltas, terminal failure, and the final accumulated transcript. */
  readonly events: Stream.Stream<ProviderVoiceTranscriptionEvent>;
  /** Stops capture and drains the provider; `finished` follows every earlier delta. */
  readonly stop: Effect.Effect<void, ProviderVoiceTranscriptionError>;
}

export interface ProviderVoiceTranscription {
  /**
   * Starts recording on the machine hosting the provider. The returned stream's scope owns the
   * provider process and cancels recording when that scope closes.
   */
  readonly start: (input: {
    readonly cwd: string;
    readonly language: string;
  }) => Effect.Effect<
    ProviderVoiceTranscriptionStream,
    ProviderVoiceTranscriptionError,
    Scope.Scope
  >;
}
