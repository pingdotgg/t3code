/** What a host needs from Workers AI's answer; the rest (words, vtt) stays here. */
export type Segment = {
  readonly start: number;
  readonly end: number;
  readonly text: string;
  readonly avg_logprob?: number;
  readonly no_speech_prob?: number;
};

export type Recognition = {
  readonly text: string;
  readonly segments: ReadonlyArray<Segment>;
  readonly duration: number | null;
  readonly durationAfterVad: number | null;
  readonly language: string | null;
};

const num = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

export function toRecognition(output: unknown): Recognition {
  const value = (typeof output === "object" && output !== null ? output : {}) as Record<
    string,
    unknown
  >;
  const info = (
    typeof value.transcription_info === "object" && value.transcription_info !== null
      ? value.transcription_info
      : {}
  ) as Record<string, unknown>;
  const segments = Array.isArray(value.segments) ? value.segments : [];
  return {
    text: typeof value.text === "string" ? value.text : "",
    segments: segments.flatMap((raw): Segment[] => {
      const segment = (raw ?? {}) as Record<string, unknown>;
      const start = num(segment.start);
      const end = num(segment.end);
      if (start === undefined || end === undefined || typeof segment.text !== "string") return [];
      const avg = num(segment.avg_logprob);
      const noSpeech = num(segment.no_speech_prob);
      return [
        {
          start,
          end,
          text: segment.text,
          ...(avg === undefined ? {} : { avg_logprob: avg }),
          ...(noSpeech === undefined ? {} : { no_speech_prob: noSpeech }),
        },
      ];
    }),
    duration: num(info.duration) ?? null,
    durationAfterVad: num(info.duration_after_vad) ?? null,
    language: typeof info.language === "string" ? info.language : null,
  };
}
