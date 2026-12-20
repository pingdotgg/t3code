export const COMPOSER_TYPING_IDLE_MS = 1500;

export function createComposerTypingGuardState() {
  return {
    seen: new Set<string>(),
    held: new Set<string>(),
    focused: false,
    lastTypedAt: -Infinity,
  };
}

type TypingGuardEvent =
  | {
      type: "requests";
      requestIds: readonly string[];
      draftQuestionIds?: readonly string[];
      now: number;
    }
  | { type: "type"; now: number }
  | { type: "idle"; draftQuestionIds?: readonly string[] }
  | { type: "reveal"; requestIds: readonly string[] }
  | { type: "focus" | "blur" | "send" };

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
          state.focused &&
          (event.draftQuestionIds?.includes(id) ||
            event.now - state.lastTypedAt < COMPOSER_TYPING_IDLE_MS)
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
    case "type":
      return { ...state, lastTypedAt: event.now };
    case "focus":
      return { ...state, focused: true };
    case "idle": {
      const held = new Set(event.draftQuestionIds?.filter((id) => state.held.has(id)));
      return { ...state, held: held.size === state.held.size ? state.held : held };
    }
    case "reveal": {
      const held = new Set([...state.held].filter((id) => !event.requestIds.includes(id)));
      return { ...state, held: held.size === state.held.size ? state.held : held };
    }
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
