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
  /**
   * Its composer left while it recorded, as a new-thread draft's does with its page. The
   * indicator finishes it into the stored draft, as apps/web's session does.
   */
  detached: Schema.Boolean,
});
export type VoiceOwner = typeof VoiceOwner.Type;

/** What the off-screen indicator asks of the composer that owns the dictation. */
export type VoiceOwnerRequest = "stop" | "cancel" | "retry" | "skip";

/** What a mounted draft composer hears about its draft's detached dictation. */
export type DraftVoiceDelivery =
  | { readonly _tag: "Adopt" }
  | { readonly _tag: "Transcript"; readonly text: string };

const make = () => {
  type Claim = {
    readonly owner: VoiceOwner;
    readonly activity: Stream.Stream<VoiceActivity>;
    readonly token: object;
  };
  let current: Claim | null = null;
  // The newest claim, kept after it ends, so a draft composer leaving knows what it last did.
  let recent: Claim | null = null;
  let detached: Omit<Claim, "token"> | null = null;
  const watchers = new Set<(owner: VoiceOwner | null) => void>();
  const takers = new Map<string, (request: VoiceOwnerRequest) => void>();
  const drafts = new Map<string, (delivery: DraftVoiceDelivery) => void>();
  const publish = () => {
    const owner = current?.owner ?? detached?.owner ?? null;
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
            current = recent = { owner, activity, token };
            // A new dictation, or the draft's composer taking its recording back, ends the detached one.
            detached = null;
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
    /**
     * A mounted draft composer that has no thread to keep it alive. It takes its draft's detached
     * recording back and receives the transcript of one finished while it is here. When it
     * unmounts while recording, the recording carries on detached; `recording` tells a recording
     * still under way from one stopped or cancelled just before.
     */
    draft: (key: string, recording: Effect.Effect<boolean>) =>
      Stream.callback<DraftVoiceDelivery>((queue) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            const deliver = (delivery: DraftVoiceDelivery) => Queue.offerUnsafe(queue, delivery);
            drafts.set(key, deliver);
            if (detached?.owner.key === key && detached.owner.voice === "recording") {
              deliver({ _tag: "Adopt" });
            }
            return deliver;
          }),
          (deliver) =>
            Effect.gen(function* () {
              if (drafts.get(key) === deliver) drafts.delete(key);
              const last = recent;
              if (last?.owner.key !== key || last.owner.voice !== "recording") return;
              if (!(yield* recording) || recent !== last) return;
              detached = {
                owner: { ...last.owner, presented: false, detached: true },
                activity: last.activity,
              };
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
          watch(current?.owner ?? detached?.owner ?? null);
          return watch;
        }),
        (watch) => Effect.sync(() => watchers.delete(watch)),
      ),
    ),
    /** The owner's microphone level, read from the environment its composer records on. */
    activity: Stream.suspend(() => current?.activity ?? detached?.activity ?? Stream.empty),
    request: (key: string, request: VoiceOwnerRequest) =>
      Effect.sync(() => takers.get(key)?.(request)),
    /** Moves the detached dictation of `key` on; ignored once it ended or was taken back. */
    updateDetached: (key: string, update: Pick<VoiceOwner, "voice" | "error">) =>
      Effect.sync(() => {
        if (detached?.owner.key !== key) return;
        detached = { ...detached, owner: { ...detached.owner, ...update } };
        publish();
      }),
    /** Ends the detached dictation of `key`. */
    endDetached: (key: string) =>
      Effect.sync(() => {
        if (detached?.owner.key !== key) return;
        detached = null;
        publish();
      }),
    /**
     * Hands a detached dictation's transcript to its draft's composer when one is mounted;
     * false when none is, so the caller writes the stored draft.
     */
    deliver: (key: string, text: string) =>
      Effect.sync(() => {
        const deliver = drafts.get(key);
        deliver?.({ _tag: "Transcript", text });
        return deliver !== undefined;
      }),
  };
};

export type VoiceOwnersService = ReturnType<typeof make>;

/** One per window, so nothing provides it. */
export class VoiceOwners extends Context.Reference<VoiceOwnersService>(
  "@t3tools/web-effect/components/composer/VoiceOwners",
  { defaultValue: make },
) {}
