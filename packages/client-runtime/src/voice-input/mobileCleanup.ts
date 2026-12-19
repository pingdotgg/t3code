import { DEFAULT_SPEECH_POST_PROCESSING_PROMPT, type SpeechCleanupStyle } from "@t3tools/contracts";
import { speechCleanupPrompt } from "@t3tools/shared/speechCleanup";
import type { PreparedConnection } from "../connection/model.ts";
import { postProcessEnvironmentTranscript } from "./environment.ts";
import type { VoiceTranscriptSegment } from "./transcription.ts";

type Preferences = {
  readonly speechCleanupStyle?: SpeechCleanupStyle;
  readonly speechCleanupGrant?: string | null;
};

export function prepareMobileSpeechCleanup(
  preferences: () => Preferences,
  connection: () => PreparedConnection | null,
  run: (
    request: ReturnType<typeof postProcessEnvironmentTranscript>,
    signal: AbortSignal,
    canSend: () => boolean,
  ) => Promise<{ readonly text: string }>,
) {
  const { speechCleanupStyle: style = "clean", speechCleanupGrant: grant } = preferences();
  const prepared = grant && style !== "off" ? connection() : null;
  const canSend = () => {
    const current = preferences();
    return (
      current.speechCleanupGrant === grant &&
      (current.speechCleanupStyle ?? "clean") === style &&
      connection() === prepared
    );
  };
  return {
    style,
    postProcess(
      text: string,
      signal: AbortSignal,
      segments: readonly VoiceTranscriptSegment[] = [],
    ) {
      if (!prepared || signal.aborted || !canSend()) return null;
      const prompt = speechCleanupPrompt(style);
      // One request per recording. Keep timing, markup instructions and attachments on the device.
      const timed = segments.length > 1;
      const transcript = timed ? segments.map((s) => s.text.replace(/\s+/g, " ")).join("\n") : text;
      const request = postProcessEnvironmentTranscript(
        prepared,
        transcript,
        { text: "", selection: { start: 0, end: 0 } },
        {
          speechCustomWords: [],
          speechPostProcessingPrompt: timed
            ? {
                mode: "custom",
                customInstructions:
                  (prompt.customInstructions || DEFAULT_SPEECH_POST_PROCESSING_PROMPT) +
                  "\n\nEach line is a separate timed narration segment. Return exactly one nonempty line for each input line, in the same order. Do not merge, split, reorder or number lines.",
              }
            : prompt,
        },
        canSend,
      );
      return run(request, signal, canSend).then((result) => {
        const cleaned = result.text.trim();
        if (!cleaned || signal.aborted || !canSend()) return { text, segments };
        const lines = timed ? cleaned.split(/\r?\n/) : [cleaned];
        if (timed && (lines.length !== segments.length || lines.some((line) => !line.trim())))
          return { text, segments };
        return {
          text: lines.join(" "),
          segments: segments.map((segment, index) => ({ ...segment, text: lines[index]!.trim() })),
        };
      });
    },
  };
}
