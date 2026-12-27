import * as Latch from "effect/Latch";

const running = new Set<string>();

/** Open while work marked by `setBackgroundUse` runs. */
export const backgroundUse = Latch.makeUnsafe(false);

/**
 * Marks work that goes on after the user leaves a phone app and still needs its environments, such
 * as reading a reply aloud. While any runs, a lost connection comes back as if the app were open.
 */
export function setBackgroundUse(work: "read-aloud" | "uploads", isRunning: boolean): void {
  if (isRunning) running.add(work);
  else running.delete(work);
  if (running.size > 0) Latch.openUnsafe(backgroundUse);
  else Latch.closeUnsafe(backgroundUse);
}
