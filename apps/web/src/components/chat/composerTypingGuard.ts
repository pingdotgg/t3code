export const COMPOSER_TYPING_IDLE_MS = 1500;

export function createComposerTypingGuardState() {
  return {
    seen: new Set<string>(),
    held: new Set<string>(),
    focused: false,
    hasDraft: false,
    dictating: false,
    lastTypedAt: -Infinity,
  };
}

type TypingGuardEvent =
  | { type: "requests"; requestIds: readonly string[]; now: number }
  | { type: "type"; now: number }
  | { type: "composition"; hasDraft: boolean; dictating: boolean }
  | { type: "focus" | "blur" | "send" | "idle" };

export function updateComposerTypingGuard(
  state: ReturnType<typeof createComposerTypingGuardState>,
  event: TypingGuardEvent,
) {
  switch (event.type) {
    case "requests": {
      const seen = new Set(state.seen);
      const held = new Set([...state.held].filter((id) => event.requestIds.includes(id)));
      for (const id of event.requestIds) {
        if (
          !seen.has(id) &&
          (state.dictating ||
            (state.focused &&
              (state.hasDraft || event.now - state.lastTypedAt < COMPOSER_TYPING_IDLE_MS)))
        ) {
          held.add(id);
        }
        seen.add(id);
      }
      return {
        ...state,
        seen,
        held:
          held.size === state.held.size && [...held].every((id) => state.held.has(id))
            ? state.held
            : held,
      };
    }
    case "composition":
      if (state.hasDraft === event.hasDraft && state.dictating === event.dictating) return state;
      return {
        ...state,
        hasDraft: event.hasDraft,
        dictating: event.dictating,
        held:
          !event.dictating && (!event.hasDraft || !state.focused) && state.held.size > 0
            ? new Set<string>()
            : state.held,
      };
    case "type":
      return { ...state, lastTypedAt: event.now };
    case "focus":
      return { ...state, focused: true };
    case "idle":
      if (state.dictating || (state.focused && state.hasDraft)) return state;
      return {
        ...state,
        held: state.held.size === 0 ? state.held : new Set<string>(),
        lastTypedAt: -Infinity,
      };
    case "blur":
    case "send":
      return {
        ...state,
        held: state.held.size === 0 ? state.held : new Set<string>(),
        lastTypedAt: -Infinity,
        focused: event.type === "blur" ? false : state.focused,
      };
  }
}
