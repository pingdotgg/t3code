import type { SpeechPostProcessingOptions } from "@t3tools/contracts/speech";
import { msg } from "gt-i18n";

import type { PreparedConnection } from "../connection/model.ts";
import { translatableError } from "../errors/translatable.ts";
import type { VoiceDraftSnapshot } from "./controller.ts";
import { postProcessEnvironmentTranscript } from "./environment.ts";

/** Transcript cleanup as it was chosen when a recording started. */
export interface TranscriptCleanup {
  readonly options: SpeechPostProcessingOptions;
  /** The draft's environment, which runs the cleanup model. */
  readonly prepared: PreparedConnection | null;
}

type DraftContext = Pick<VoiceDraftSnapshot, "text" | "selection">;

function cleanupContext({ text, selection }: DraftContext): DraftContext {
  const limit = 1_024;
  const start = Math.max(0, Math.min(selection.start, text.length));
  const end = Math.max(start, Math.min(selection.end, text.length));
  const before = text.slice(Math.max(0, start - limit), start);
  const selected = text.slice(start, Math.min(end, start + limit));
  return {
    text: before + selected + text.slice(end, end + limit),
    selection: { start: before.length, end: before.length + selected.length },
  };
}

/** Cleans up a transcript with the draft text around it. Null when cleanup is off. */
export function cleanUpTranscript(input: {
  readonly cleanup: TranscriptCleanup | null | undefined;
  readonly transcript: string;
  readonly draft: DraftContext;
  /** Whether the choice made when the recording started still stands. */
  readonly canSend: () => boolean;
  readonly run: (
    effect: ReturnType<typeof postProcessEnvironmentTranscript>,
  ) => Promise<{ readonly text: string }>;
}): Promise<string> | null {
  if (!input.cleanup || !input.canSend()) return null;
  const { options, prepared } = input.cleanup;
  if (!prepared)
    return Promise.reject(
      translatableError(msg("The draft's environment is unavailable for transcript cleanup.")),
    );
  return input
    .run(
      postProcessEnvironmentTranscript(
        prepared,
        input.transcript,
        cleanupContext(input.draft),
        options,
        input.canSend,
      ),
    )
    .then((result) => result.text);
}
