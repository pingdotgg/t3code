import type { RuntimeMode } from "@t3tools/contracts";

type SendRuntimeModes = {
  /** The pick when Send was pressed, null for none; undefined when the caller took no snapshot. */
  readonly pressed: RuntimeMode | null | undefined;
  /** The composer's pick now, which may be later than the press. */
  readonly picked: RuntimeMode | undefined;
  /** The mode the thread holds. */
  readonly saved: RuntimeMode;
  /** A run of the thread is in progress, so the message would queue behind it or steer it. */
  readonly busy: boolean;
};

const sendRuntimeMode = (modes: SendRuntimeModes) =>
  (modes.pressed === undefined ? modes.picked : modes.pressed) ?? modes.saved;

/**
 * Saving a mode replaces the session of a provider that cannot change it in place, which ends
 * the run in progress; so a send that changes the mode waits for the thread to be idle.
 */
export const runtimeModeChangeWaits = (modes: SendRuntimeModes) =>
  modes.busy && sendRuntimeMode(modes) !== modes.saved;

/**
 * The composer's settings once the thread holds `saved`: a pick of that mode is used up, so it
 * stops overriding later changes made elsewhere; a different pick, made since, stays.
 */
export function withoutSavedRuntimeMode<S extends { readonly runtimeMode?: RuntimeMode }>(
  settings: S,
  saved: RuntimeMode,
): Omit<S, "runtimeMode"> | S {
  if (settings.runtimeMode !== saved) return settings;
  const { runtimeMode: _, ...rest } = settings;
  return rest;
}

/**
 * Sends a message to an existing thread under the composer's permissions. The message carries
 * none, so a mode the thread does not hold is saved on it first, and the message waits for that.
 */
export async function sendWithRuntimeMode<R extends { readonly _tag: string }, F>(
  input: SendRuntimeModes & {
    readonly save: (runtimeMode: RuntimeMode) => Promise<R>;
    readonly send: (runtimeMode: RuntimeMode) => Promise<R>;
    /** The answer when the change has to wait; nothing was saved or sent. */
    readonly refuse: () => F;
  },
): Promise<R | F> {
  if (runtimeModeChangeWaits(input)) return input.refuse();
  const runtimeMode = sendRuntimeMode(input);
  if (runtimeMode !== input.saved) {
    const saved = await input.save(runtimeMode);
    if (saved._tag !== "Success") return saved;
  }
  return input.send(runtimeMode);
}
