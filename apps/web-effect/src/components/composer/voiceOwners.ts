import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import type { VoiceActivity, VoiceCaptureError } from "../../services/ComposerApi.ts";
import type { AppleSpeechError } from "../desktop/speech/appleSpeech.ts";
import { VoiceError, VoiceState, VoiceTarget } from "./composerState.ts";

/** The draft a dictation records into, as apps/web's voice session target. */
export const VoiceOwner = Schema.Struct({
  /** The composer's draft key. */
  key: Schema.String,
  thread: Schema.NullOr(ScopedThreadRef),
  label: Schema.NullOr(Schema.String),
  voice: VoiceState,
  error: Schema.NullOr(VoiceError),
  target: VoiceTarget,
  /** The transcript under cleanup, which Skip adds as it is. */
  transcript: Schema.NullOr(Schema.String),
  /** Its composer is on screen and shows the dictation itself. */
  presented: Schema.Boolean,
  /**
   * Its composer left while it recorded, as a new-thread draft's does with its page. The
   * indicator finishes it into the stored draft, as apps/web's session does.
   */
  detached: Schema.Boolean,
  /**
   * apps/web's attachRecording: a raw recording, which attaches to the draft on this machine
   * instead of being transcribed, even once its composer left.
   */
  raw: Schema.optional(Schema.Struct({ environmentId: EnvironmentId })),
});
export type VoiceOwner = typeof VoiceOwner.Type;

/** A dictation's work apart from its composer: turning speech into text, or tidying that text. */
export type VoiceJobStage = "transcription" | "cleanup";

/** What the off-screen indicator asks of the composer that owns the dictation. */
export type VoiceOwnerRequest = "stop" | "cancel" | "retry" | "skip";

/** What a mounted draft composer hears about its draft's detached dictation. */
export type DraftVoiceDelivery =
  | { readonly _tag: "Adopt"; readonly raw: boolean }
  | { readonly _tag: "Recording"; readonly file: File }
  | { readonly _tag: "Transcript"; readonly text: string; readonly target: VoiceTarget };

type TranscriptionError = VoiceCaptureError | AppleSpeechError;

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
  // The one transcription or cleanup under way, which outlives the composer that started it. A
  // finished one stays until its composer settles it, so one that leaves first still hands it on.
  let job: {
    readonly key: string;
    readonly stage: VoiceJobStage;
    readonly fiber: Fiber.Fiber<string, TranscriptionError>;
  } | null = null;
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
     * A mounted composer of draft `key`. It takes its draft's detached recording back and receives
     * the transcript of one finished while it is here. When it unmounts while recording, or while
     * its transcription or cleanup runs, the dictation carries on detached; `recording` tells a
     * recording still under way from one stopped or cancelled just before.
     */
    draft: (key: string, recording: Effect.Effect<boolean>) =>
      Stream.callback<DraftVoiceDelivery>((queue) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            const deliver = (delivery: DraftVoiceDelivery) => Queue.offerUnsafe(queue, delivery);
            drafts.set(key, deliver);
            if (detached?.owner.key === key && detached.owner.voice === "recording") {
              deliver({ _tag: "Adopt", raw: detached.owner.raw !== undefined });
            }
            return deliver;
          }),
          (deliver) =>
            Effect.gen(function* () {
              if (drafts.get(key) === deliver) drafts.delete(key);
              const last = recent;
              if (last?.owner.key !== key) return;
              const finishing =
                (last.owner.voice === "transcribing" || last.owner.voice === "cleaning") &&
                job?.key === key;
              if (!finishing) {
                if (last.owner.voice !== "recording") return;
                if (!(yield* recording) || recent !== last) return;
              }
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
    /**
     * Runs a dictation's transcription or cleanup for `key` apart from its composer, which awaits
     * it. When the composer leaves first, the work goes on and `takeJob` hands it to the
     * indicator, as apps/web's session finishes a dictation without its editor.
     */
    transcribe: Effect.fn("VoiceOwners.transcribe")(function* (
      key: string,
      stage: VoiceJobStage,
      work: Effect.Effect<string, TranscriptionError>,
    ) {
      const fiber = yield* Effect.forkDetach(work);
      if (job !== null) yield* Fiber.interrupt(job.fiber);
      const started = { key, stage, fiber };
      job = started;
      // A composer that leaves is interrupted here and keeps the job for the indicator. A text it
      // has yet to take in stays too, until `settle`, as does a failed cleanup, whose original
      // transcript the indicator adds when the composer leaves before taking the failure in.
      return yield* Fiber.join(fiber).pipe(
        Effect.onExit((exit) =>
          Effect.sync(() => {
            if (
              stage === "transcription" &&
              Exit.isFailure(exit) &&
              !Exit.hasInterrupts(exit) &&
              job === started
            )
              job = null;
          }),
        ),
      );
    }),
    /** Its composer took in the ended work of `key`, so leaving no longer hands it on. */
    settle: (key: string) =>
      Effect.sync(() => {
        if (job?.key === key && job.fiber.pollUnsafe() !== undefined) job = null;
      }),
    /** Abandons the work of `key`, as Cancel or Skip in its composer does. */
    dropJob: (key: string) =>
      Effect.suspend(() => {
        const current = job;
        if (current?.key !== key) return Effect.void;
        job = null;
        return Fiber.interrupt(current.fiber);
      }),
    /** The work of `key` its composer left behind, once: which it is, and its text when it ends. */
    takeJob: (key: string) =>
      Effect.sync(() => {
        const current = job;
        if (current?.key !== key) return null;
        job = null;
        return { stage: current.stage, text: Fiber.join(current.fiber) };
      }),
    /** Moves the detached dictation of `key` on; ignored once it ended or was taken back. */
    updateDetached: (
      key: string,
      update: Pick<VoiceOwner, "voice" | "error"> & Partial<Pick<VoiceOwner, "transcript">>,
    ) =>
      Effect.sync(() => {
        if (detached?.owner.key !== key) return;
        detached = { ...detached, owner: { ...detached.owner, ...update } };
        publish();
      }),
    /** A dictation of draft `key` is recording, transcribing or cleaning up, here or detached. */
    busy: (key: string) =>
      Effect.sync(
        () => current?.owner.key === key || detached?.owner.key === key || job?.key === key,
      ),
    /** The detached dictation of `key` is still recording, so its returning composer takes it. */
    recordingDetached: (key: string) =>
      Effect.sync(() => detached?.owner.key === key && detached.owner.voice === "recording"),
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
    deliver: (key: string, text: string, target: VoiceTarget) =>
      Effect.sync(() => {
        const deliver = drafts.get(key);
        deliver?.({ _tag: "Transcript", text, target });
        return deliver !== undefined;
      }),
    /** As `deliver`, for a detached raw recording: its draft's composer attaches the file. */
    deliverRecording: (key: string, file: File) =>
      Effect.sync(() => {
        const deliver = drafts.get(key);
        deliver?.({ _tag: "Recording", file });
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
