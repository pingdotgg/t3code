import * as Config from "effect/Config";
import * as Effect from "effect/Effect";

/**
 * Files lands dark: it runs only when the host's own configuration turns it on
 * (`KIN_FILES_ENABLED`), read once at start and never from a client, a tool or a tap. Off, no
 * Files method answers, nothing is mirrored, swept or expired, and nothing is made on disk.
 */
export const filesSwitch = Config.Boolean("KIN_FILES_ENABLED").pipe(
  Config.withDefault(false),
  Effect.catch((error) =>
    Effect.logError("Kin Files off: invalid KIN_FILES_ENABLED.", error.message).pipe(
      Effect.as(false),
    ),
  ),
);
