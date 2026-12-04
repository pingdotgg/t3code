import { TextGenerationError } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

/**
 * Watches one Improve prompt run so a late result touches only the draft it started from.
 * The composer calls `dispose` when it shows another draft, unmounts, or leaves the screen;
 * `subscribe` fires on draft store changes, so an edit counts even if it is later undone.
 */
export function watchPromptImprovement(input: {
  readonly readText: () => string;
  readonly subscribe: (listener: () => void) => () => void;
}) {
  const original = input.readText();
  let edited = false;
  let disposed = false;
  const unsubscribe = input.subscribe(() => {
    if (input.readText() !== original) edited = true;
  });
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    unsubscribe();
  };
  return {
    original,
    dispose,
    /** "gone": the run was disposed, so its result must not surface. */
    finish: (): "gone" | "edited" | "current" => {
      if (disposed) return "gone";
      dispose();
      return edited || input.readText() !== original ? "edited" : "current";
    },
  };
}

const isTextGenerationError = Schema.is(TextGenerationError);

/** The server's reason without the operation name a TextGenerationError message carries. */
export const promptImprovementFailureDetail = (error: unknown) =>
  isTextGenerationError(error) ? error.detail : null;
