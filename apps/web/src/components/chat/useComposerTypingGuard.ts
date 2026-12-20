import { useEffect, useState } from "react";
import {
  COMPOSER_TYPING_IDLE_MS,
  createComposerTypingGuardState,
  updateComposerTypingGuard,
} from "./composerTypingGuard";

export function useComposerTypingGuard(
  scope: string,
  requestIds: readonly string[],
  draftQuestionIds: readonly string[],
) {
  const requestsKey = JSON.stringify([requestIds, draftQuestionIds]);
  const [snapshot, setSnapshot] = useState(() => ({
    scope,
    requestsKey,
    state: updateComposerTypingGuard(createComposerTypingGuardState(), {
      type: "requests",
      requestIds,
      draftQuestionIds,
      now: Date.now(),
    }),
  }));
  const state = snapshot.state;
  if (snapshot.scope !== scope || snapshot.requestsKey !== requestsKey) {
    setSnapshot((current) => ({
      scope,
      requestsKey,
      state: updateComposerTypingGuard(
        current.scope === scope
          ? current.state
          : { ...createComposerTypingGuardState(), focused: current.state.focused },
        { type: "requests", requestIds, draftQuestionIds, now: Date.now() },
      ),
    }));
  }
  const dispatch = (event: Parameters<typeof updateComposerTypingGuard>[1]) => {
    setSnapshot((current) => ({
      ...current,
      state: updateComposerTypingGuard(current.state, event),
    }));
  };
  const onDraftChange = () => dispatch({ type: "type", now: Date.now() });
  const onFocus = () => dispatch({ type: "focus" });
  const onBlur = () => dispatch({ type: "blur" });
  const onSend = () => dispatch({ type: "send" });
  const onReveal = (ids: readonly string[]) => dispatch({ type: "reveal", requestIds: ids });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- schedules a timer that releases held requests once typing has been idle long enough
  useEffect(() => {
    if (![...state.held].some((id) => !draftQuestionIds.includes(id))) return;
    const timeout = window.setTimeout(
      () => dispatch({ type: "idle", draftQuestionIds }),
      Math.max(0, state.lastTypedAt + COMPOSER_TYPING_IDLE_MS - Date.now()),
    );
    return () => window.clearTimeout(timeout);
  }, [state.held, state.lastTypedAt, draftQuestionIds, dispatch]);
  return {
    heldRequestIds: state.held,
    onDraftChange,
    onFocus,
    onBlur,
    onSend,
    onReveal,
  };
}
