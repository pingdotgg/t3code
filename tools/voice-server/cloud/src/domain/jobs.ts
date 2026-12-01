/*
 * Recordings phones upload straight to gils-voice. The calls and answers are those of a host's
 * voice service (tools/voice-server/src/httpServer.ts), so the phone's outbox and its background
 * upload treat this Worker as one more voice server. It only transcribes: the phone sends the words.
 */

export type CloudJobStatus = "transcribing" | "done" | "failed";

export type CloudJob = {
  readonly id: string;
  readonly status: CloudJobStatus;
  readonly transcript: string | null;
  /** Unclear words kept back from the phone until it retries. */
  readonly heldTranscript: string | null;
  readonly speaker: string | null;
  readonly lastError: string | null;
  /** Failed here, but another voice server (a host with whisper.cpp) can still do it. */
  readonly elsewhere: boolean;
  readonly audioSeconds: number;
  readonly startedAt: number;
};

/** The phone records AAC at 48 kbit/s. Booked before the model runs; its own measure is added. */
export const AAC_BYTES_PER_SECOND = 6_000;
/**
 * Larger recordings go to a host, which sends Workers AI a tenth of the size as Opus. About 20
 * minutes; base64 makes 10 MB of it, the most the hosts send too.
 */
export const MAX_DIRECT_AUDIO_BYTES = 7_500_000;
/** A transcription that ran this long without an answer died with its request; a new upload redoes it. */
export const STALE_TRANSCRIPTION_MS = 5 * 60_000;
/** Finished jobs the phone never acknowledged. */
export const JOB_KEPT_MS = 2 * 86_400_000;

const JOB_ID = /^[A-Za-z0-9_-]{1,128}$/;
export const isValidJobId = (id: string) => JOB_ID.test(id);

const LANGUAGE = /^[a-z]{2,3}$/;
const MAX_SPEAKER_CHARS = 60;

export const estimatedSeconds = (audioBytes: number): number =>
  Math.max(1, audioBytes / AAC_BYTES_PER_SECOND);

/** Refusals a host may still get around: whisper.cpp on the PC, or Opus for long audio. */
export type Refusal = "ai-unavailable" | "cap-reached" | "ai-failed" | "too-large";

export const REFUSAL_MESSAGES: Readonly<Record<Refusal, string>> = {
  "ai-unavailable": "Cloud transcription is switched off right now.",
  "cap-reached": "Today's cloud transcription minutes are used up.",
  "ai-failed": "Cloud transcription failed.",
  "too-large": "The recording is too long for cloud transcription.",
};

export const UNCLEAR_MESSAGE = "Too quiet or noisy to understand. Retry to transcribe it anyway.";

export type UploadMeta = { readonly language: string | undefined; readonly speaker: string | null };

/** The first line of an upload, as the phone's outbox writes it; unknown fields are ignored. */
export function parseUploadMeta(line: string): UploadMeta | null {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null) return null;
  const { language, speaker } = value as Record<string, unknown>;
  const name =
    typeof speaker === "string"
      ? speaker
          .replace(/[\]\r\n]/g, "")
          .trim()
          .slice(0, MAX_SPEAKER_CHARS)
      : "";
  return {
    language: typeof language === "string" && LANGUAGE.test(language) ? language : undefined,
    speaker: name || null,
  };
}

/** Splits an upload into its metadata line and the audio after it. */
export function splitUpload(
  body: Uint8Array,
): { readonly meta: UploadMeta; readonly audio: Uint8Array } | null {
  const newline = body.indexOf(10);
  if (newline <= 0 || newline > 256 * 1024) return null;
  const meta = parseUploadMeta(new TextDecoder().decode(body.subarray(0, newline)));
  const audio = body.subarray(newline + 1);
  return meta && audio.length > 0 ? { meta, audio } : null;
}

/** Workers AI usually needs a tenth of the audio's length; the phone moves on past three times that. */
const expectedMillis = (audioSeconds: number) => 3_000 + audioSeconds * 150;

/** What the phone reads from GET /v1/jobs/:id, in the host service's shape. */
export function publicJob(job: CloudJob, now: number) {
  const progress =
    job.status === "transcribing"
      ? (() => {
          const expected = expectedMillis(job.audioSeconds);
          const elapsed = Math.max(0, now - job.startedAt);
          return {
            stage: "transcribing" as const,
            fraction: Math.min(0.95, elapsed / expected),
            remainingSeconds: Math.max(1, Math.ceil((expected - elapsed) / 1_000)),
            engine: "cloud" as const,
            audioSeconds: job.audioSeconds,
          };
        })()
      : null;
  return {
    ...(progress ? { progress } : {}),
    id: job.id,
    // The phone knows "queued | transcribing | sending | done | failed".
    status: job.status,
    mode: "draft" as const,
    steer: false,
    transcript: job.transcript,
    queuePosition: null,
    lastError: job.lastError,
    attempts: 0,
    retryInSeconds: null,
    speaker: job.speaker,
    ...(job.elsewhere ? { elsewhere: true } : {}),
  };
}
