import * as Schema from "effect/Schema";

export const FactoryStatusInput = Schema.Struct({});

export const FactoryStatusResult = Schema.NullOr(Schema.String);

const FACTORY_MESSAGE_MAX_CHARS = 4_000;
const FACTORY_SPEC_MAX_BYTES = 64 * 1024;

const Key = Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(100));
const isWritten = Schema.makeFilter(
  // A program argument ends at a NUL, so text that holds one cannot be passed on whole.
  (text: string) => text.trim() !== "" && !text.includes("\0"),
  { expected: "text without NUL characters that is not blank" },
);

export const FactoryForemanSendInput = Schema.Struct({
  project: Key,
  text: Schema.String.check(Schema.isMaxLength(FACTORY_MESSAGE_MAX_CHARS), isWritten),
  /** Steer the running turn instead of queueing behind it. */
  steer: Schema.optionalKey(Schema.Boolean),
  /** An agent row's `key` in the status document. Without it, the project's own Foreman. */
  agentKey: Schema.optionalKey(Key),
});
export type FactoryForemanSendInput = typeof FactoryForemanSendInput.Type;

/** Takes nothing: the program and its arguments are fixed on the server. */
export const FactoryCheckNowInput = Schema.Struct({});

export const FactoryAnswerNeedInput = Schema.Struct({
  /** A `needsYou` row's `key` in the status document. */
  id: Key,
  /** One of that row's `choices`, word for word. */
  answer: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(500)),
});
export type FactoryAnswerNeedInput = typeof FactoryAnswerNeedInput.Type;

export const FactorySaveSpecInput = Schema.Struct({
  project: Key,
  text: Schema.String.check(
    Schema.makeFilter(
      (text: string) => new TextEncoder().encode(text).byteLength <= FACTORY_SPEC_MAX_BYTES,
      { expected: `at most ${FACTORY_SPEC_MAX_BYTES} bytes of UTF-8` },
    ),
    isWritten,
  ),
});
export type FactorySaveSpecInput = typeof FactorySaveSpecInput.Type;

const FACTORY_ACTION_PROBLEMS = {
  "not-current": "That is not in the factory's current status.",
  "too-soon": "The last check is still running or started less than a minute ago.",
  failed: "The factory could not do that.",
} as const;

/** Carries no cause: what a program printed may hold a path or a key. */
export class FactoryActionError extends Schema.TaggedError<FactoryActionError>()(
  "FactoryActionError",
  { reason: Schema.Literals(["not-current", "too-soon", "failed"]) },
) {
  override get message(): string {
    return FACTORY_ACTION_PROBLEMS[this.reason];
  }
}
