import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

// A job waits for the GPU and for retries; a day covers both.
const ATTESTATION_TTL_MS = 24 * 60 * 60_000;
const MAX_ATTESTATIONS = 500;

export interface VoiceAttestation {
  /** The speaker the phone's own session named, never the voice service. */
  readonly speaker: string | undefined;
}

/**
 * Dictation the voice proxy saw a signed-in phone upload. The voice service hands the transcript
 * to T3 through the local CLI like any MCP client, so its marker counts only when a job for that
 * thread passed through here. Kept in memory: after a restart such a message loses its marker's
 * trust, nothing else.
 */
export class VoiceAttestations extends Context.Service<
  VoiceAttestations,
  {
    /** A job's upload: `threadId` is empty for a draft, which names its thread on handover. */
    readonly recordUpload: (
      jobId: string,
      input: { readonly threadId: string; readonly speaker: string | undefined },
    ) => Effect.Effect<void>;
    readonly recordHandover: (jobId: string, threadId: string) => Effect.Effect<void>;
    /** The oldest unexpired dictation for the thread, without using it up. */
    readonly peek: (threadId: string) => Effect.Effect<Option.Option<VoiceAttestation>>;
    /** Uses up the dictation `peek` returned, once its message is in the thread. */
    readonly consume: (threadId: string) => Effect.Effect<void>;
  }
>()("t3/voice/VoiceAttestations") {}

interface Entry {
  threadId: string;
  readonly speaker: string | undefined;
  readonly expiresAt: number;
}

export const make = Effect.sync(() => {
  const entries = new Map<string, Entry>();
  const prune = (now: number) => {
    for (const [jobId, entry] of entries) if (entry.expiresAt <= now) entries.delete(jobId);
    while (entries.size > MAX_ATTESTATIONS) entries.delete(entries.keys().next().value!);
  };
  const oldestFor = (threadId: string, now: number) => {
    for (const [jobId, entry] of entries) {
      if (entry.threadId === threadId && entry.expiresAt > now) return [jobId, entry] as const;
    }
    return undefined;
  };
  return {
    recordUpload: (jobId, input) =>
      Clock.currentTimeMillis.pipe(
        Effect.map((now) => {
          entries.delete(jobId);
          entries.set(jobId, {
            threadId: input.threadId,
            speaker: input.speaker,
            expiresAt: now + ATTESTATION_TTL_MS,
          });
          prune(now);
        }),
      ),
    recordHandover: (jobId, threadId) =>
      Effect.sync(() => {
        const entry = entries.get(jobId);
        if (entry !== undefined) entry.threadId = threadId;
      }),
    peek: (threadId) =>
      Clock.currentTimeMillis.pipe(
        Effect.map((now) =>
          Option.fromNullishOr(oldestFor(threadId, now)).pipe(
            Option.map(([, entry]) => ({ speaker: entry.speaker })),
          ),
        ),
      ),
    consume: (threadId) =>
      Clock.currentTimeMillis.pipe(
        Effect.map((now) => {
          const found = oldestFor(threadId, now);
          if (found !== undefined) entries.delete(found[0]);
        }),
      ),
  } satisfies VoiceAttestations["Service"];
});

export const layer = Layer.effect(VoiceAttestations, make);
