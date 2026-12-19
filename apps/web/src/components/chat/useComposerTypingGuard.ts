import { useAtom } from "@effect/atom-react";
import {
  deferredUserInputAtom,
  deferredUserInputId,
  openDictationQuestion,
} from "@t3tools/client-runtime/state/pending-user-input";
import { useEffect, useLayoutEffect, useState } from "react";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { hasActiveVoiceInput, useActiveVoiceInput } from "../../speech/voiceInputSession";
import {
  COMPOSER_TYPING_IDLE_MS,
  createComposerTypingGuardState,
  updateComposerTypingGuard,
} from "./composerTypingGuard";

export function useComposerTypingGuard(
  scope: string,
  requestIds: readonly string[],
  threadKey: string,
  questionId: string | null | undefined,
) {
  const dictating = useActiveVoiceInput(scope);
  const [savedId, setSavedId] = useAtom(deferredUserInputAtom(threadKey));
  const deferredId = deferredUserInputId(savedId, questionId, dictating);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- retain the hold across composer remounts before the recording can finish
  useLayoutEffect(() => {
    if (deferredId !== savedId) setSavedId(deferredId);
  }, [deferredId, savedId, setSavedId]);

  const requestsKey = JSON.stringify(requestIds);
  const [snapshot, setSnapshot] = useState(() => ({
    scope,
    requestsKey,
    state: updateComposerTypingGuard(createComposerTypingGuardState(), {
      type: "requests",
      requestIds,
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
        { type: "requests", requestIds, now: Date.now() },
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
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- schedules a timer that releases held requests once typing has been idle long enough
  useEffect(() => {
    if (state.held.size === 0) return;
    const timeout = window.setTimeout(
      () => dispatch({ type: "idle" }),
      Math.max(0, state.lastTypedAt + COMPOSER_TYPING_IDLE_MS - Date.now()),
    );
    return () => window.clearTimeout(timeout);
  }, [state.held, state.lastTypedAt, dispatch]);
  const questionDeferred = deferredId !== null && deferredId === questionId;
  const openQuestion = () => {
    if (
      !questionDeferred ||
      !openDictationQuestion(appAtomRegistry, threadKey, deferredId, hasActiveVoiceInput(scope))
    )
      return;
    dispatch({ type: "reveal", requestId: deferredId });
  };
  return {
    heldRequestIds: state.held,
    questionDeferred,
    openQuestion,
    onDraftChange,
    onFocus,
    onBlur,
    onSend,
  };
}
