import type {
  TandemAction,
  TandemHeard,
  TandemIntentSlip,
  TandemSessionPath,
} from "@t3tools/contracts/tandemSession";
import type * as Effect from "effect/Effect";
import type * as Stream from "effect/Stream";

import type { AskPacket } from "./TandemRules.ts";

/** Everything a decision may rest on, read when the source is about to use it. */
export interface Situation {
  readonly packet: AskPacket;
  readonly heard: TandemHeard;
  /** When the last of the words it is about was said, if any were. */
  readonly spokenAt?: number | undefined;
}

export interface Answer {
  readonly actions: ReadonlyArray<TandemAction>;
  readonly slip?: TandemIntentSlip | undefined;
  /** Set by the cluster call, which counts the versions of the words itself. */
  readonly from?: { readonly callId: string; readonly id: string; readonly heard: TandemHeard };
}

export type SourceEvent =
  /** It has read this situation; its next decision rests on it. */
  | { readonly kind: "asked"; readonly heard: TandemHeard }
  /** Heard while Tandem slept: the user wants it back. Only a source that hears the audio can tell. */
  | { readonly kind: "wake" }
  /** It answered, but nothing that can be read, and asks again only when something changes. */
  | { readonly kind: "undecided" }
  /** It hears the user now. Only for a source that hears the audio. */
  | { readonly kind: "live" }
  /** It cannot decide now, so speech goes to the Tandem thread. */
  | { readonly kind: "failed"; readonly reason: string };

/**
 * Who turns words into decisions: a model on the user's subscription, or the cluster call. A source sets its
 * own pace and hands its decisions to the session it was opened by.
 */
export interface DecisionSource {
  readonly path: Exclude<TandemSessionPath, "thread">;
  /** Gets ready to answer fast, such as when the pill opens. */
  readonly warm: Effect.Effect<void>;
  /** Something changed. `urgent` answers at once, dropping an answer that is on its way. */
  readonly changed: (urgent: boolean) => Effect.Effect<void>;
  /** Drops whatever it is deciding. */
  readonly stop: Effect.Effect<void>;
  /** It failed for want of a model, and one is there now. */
  readonly recovered: Effect.Effect<boolean>;
  readonly events: Stream.Stream<SourceEvent>;
}
