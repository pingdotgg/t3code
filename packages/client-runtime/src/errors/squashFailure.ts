import * as Cause from "effect/Cause";
import { msg } from "gt-i18n";

import { translatableError } from "./translatable.ts";

/**
 * `Cause.squash` for a failure a person will read. An interrupt-only cause carries no error, and
 * squashing it invents Effect's own "All fibers interrupted without error" text.
 */
export function squashFailure(cause: Cause.Cause<unknown>): unknown {
  return Cause.hasInterruptsOnly(cause)
    ? translatableError(msg("The connection dropped before this finished."))
    : Cause.squash(cause);
}
