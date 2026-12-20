import * as Effect from "effect/Effect";

// Line editors (zsh, fish, nu, bash 5.1+) enable bracketed paste when they start reading a command.
export const BRACKETED_PASTE_ON = "\x1b[?2004h";
const BRACKETED_PASTE_OFF = "\x1b[?2004l";

export function lineEditorReading(text: string, previous: boolean): boolean {
  const on = text.lastIndexOf(BRACKETED_PASTE_ON);
  const off = text.lastIndexOf(BRACKETED_PASTE_OFF);
  return on === off ? previous : on > off;
}

export const waitForShellQuiet = Effect.fnUntraced(function* (
  activity: () => number,
  busy: Effect.Effect<boolean>,
  onStartupPrompt: Effect.Effect<void> = Effect.void,
) {
  while (true) {
    const seen = activity();
    yield* Effect.sleep("3 seconds");
    if (activity() !== seen) continue;
    const running = yield* busy;
    if (activity() !== seen) continue;
    if (!running) return "quiet" as const;
    yield* onStartupPrompt;
  }
});
