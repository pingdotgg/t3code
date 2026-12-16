import type { RuntimeMode } from "@t3tools/contracts";

/**
 * Sends a message to an existing thread under the composer's permissions. The message carries
 * none, so a mode the thread does not hold is saved on it first, and the message waits for that.
 */
export async function sendWithRuntimeMode<R extends { readonly _tag: string }>(input: {
  /** The pick when Send was pressed, null for none; undefined when the caller took no snapshot. */
  readonly pressed: RuntimeMode | null | undefined;
  /** The composer's pick now, which may be later than the press. */
  readonly picked: RuntimeMode | undefined;
  /** The mode the thread holds. */
  readonly saved: RuntimeMode;
  readonly save: (runtimeMode: RuntimeMode) => Promise<R>;
  readonly send: (runtimeMode: RuntimeMode) => Promise<R>;
}): Promise<R> {
  const runtimeMode = (input.pressed === undefined ? input.picked : input.pressed) ?? input.saved;
  if (runtimeMode !== input.saved) {
    const saved = await input.save(runtimeMode);
    if (saved._tag !== "Success") return saved;
  }
  return input.send(runtimeMode);
}
