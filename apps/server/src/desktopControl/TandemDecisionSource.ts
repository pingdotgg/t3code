import type { TandemHeard, TandemSessionPath } from "@t3tools/contracts/tandemSession";
import type * as Effect from "effect/Effect";
import type * as Stream from "effect/Stream";

import type { AskPacket } from "./TandemRules.ts";

/** Everything a decision may rest on, read when the source is about to use it. */
export interface Situation {
  readonly packet: AskPacket;
  readonly heard: TandemHeard;
}

export type SourceEvent =
  /** It has read this situation; its next decision rests on it. */
  | { readonly kind: "asked"; readonly heard: TandemHeard }
  /** It cannot decide now, so speech goes to the Tandem thread. */
  | { readonly kind: "failed"; readonly reason: string };

/**
 * Who turns words into decisions: the subscription model now, the cluster call later. A source sets
 * its own pace. Its decisions reach the session through `TandemSession.decide`.
 */
export interface DecisionSource {
  readonly path: Exclude<TandemSessionPath, "thread">;
  /** Gets ready to answer fast, such as when the pill opens. */
  readonly warm: Effect.Effect<void>;
  /** Something changed. `urgent` answers at once, dropping an answer that is on its way. */
  readonly changed: (urgent: boolean) => Effect.Effect<void>;
  /** A decision arrived; the session may still be asking the decision engine about it. */
  readonly received: Effect.Effect<void>;
  /** The session took this source's decision. */
  readonly answered: Effect.Effect<void>;
  /** Drops whatever it is deciding. */
  readonly stop: Effect.Effect<void>;
  readonly events: Stream.Stream<SourceEvent>;
}
