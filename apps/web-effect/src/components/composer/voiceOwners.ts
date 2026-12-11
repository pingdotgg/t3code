import { ScopedThreadRef } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import type { VoiceActivity } from "../../services/ComposerApi.ts";
import { VoiceError, VoiceState } from "./composerState.ts";

/** The draft a dictation records into, as apps/web's voice session target. */
export const VoiceOwner = Schema.Struct({
  /** The composer's draft key. */
  key: Schema.String,
  thread: Schema.NullOr(ScopedThreadRef),
  label: Schema.NullOr(Schema.String),
  voice: VoiceState,
  error: Schema.NullOr(VoiceError),
  /** Its composer is on screen and shows the dictation itself. */
  presented: Schema.Boolean,
});
export type VoiceOwner = typeof VoiceOwner.Type;

/** What the off-screen indicator asks of the composer that owns the dictation. */
export type VoiceOwnerRequest = "stop" | "cancel" | "retry" | "skip";

const make = () => {
  let current: {
    readonly owner: VoiceOwner;
    readonly activity: Stream.Stream<VoiceActivity>;
    readonly token: object;
  } | null = null;
  const watchers = new Set<(owner: VoiceOwner | null) => void>();
  const takers = new Map<string, (request: VoiceOwnerRequest) => void>();
  const publish = () => {
    const owner = current?.owner ?? null;
    for (const watch of watchers) watch(owner);
  };
  return {
    /**
     * Names `owner` as the dictation's draft while the stream runs, and delivers the
     * indicator's requests for it. The newest claim wins; ending a claim clears only itself.
     */
    claim: (owner: VoiceOwner, activity: Stream.Stream<VoiceActivity>) =>
      Stream.callback<VoiceOwnerRequest>((queue) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            const token = {};
            const take = (request: VoiceOwnerRequest) => Queue.offerUnsafe(queue, request);
            current = { owner, activity, token };
            takers.set(owner.key, take);
            publish();
            return { token, take };
          }),
          ({ token, take }) =>
            Effect.sync(() => {
              if (takers.get(owner.key) === take) takers.delete(owner.key);
              if (current?.token !== token) return;
              current = null;
              publish();
            }),
        ),
      ),
    /** The dictation's draft, now and as it changes; null with no dictation under way. */
    owner: Stream.callback<VoiceOwner | null>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const watch = (owner: VoiceOwner | null) => Queue.offerUnsafe(queue, owner);
          watchers.add(watch);
          watch(current?.owner ?? null);
          return watch;
        }),
        (watch) => Effect.sync(() => watchers.delete(watch)),
      ),
    ),
    /** The owner's microphone level, read from the environment its composer records on. */
    activity: Stream.suspend(() => current?.activity ?? Stream.empty),
    request: (key: string, request: VoiceOwnerRequest) =>
      Effect.sync(() => takers.get(key)?.(request)),
  };
};

/** One per window, so nothing provides it. */
export class VoiceOwners extends Context.Reference<ReturnType<typeof make>>(
  "@t3tools/web-effect/components/composer/VoiceOwners",
  { defaultValue: make },
) {}
