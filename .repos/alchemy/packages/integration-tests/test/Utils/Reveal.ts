import * as Redacted from "effect/Redacted";

/**
 * The plain value of a secret an SDK returned: distilled decodes sensitive
 * fields as `Redacted`, older shapes as plain strings.
 */
export const reveal = <A>(value: A | Redacted.Redacted<A>): A =>
  Redacted.isRedacted(value) ? Redacted.value(value) : value;
