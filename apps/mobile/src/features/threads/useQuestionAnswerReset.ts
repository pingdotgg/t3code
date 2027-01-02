import { useEffect, useRef, type RefObject } from "react";

export function useQuestionAnswerReset(
  inputRef: RefObject<{ clear(): void } | null>,
  resetVersion: number,
) {
  const previous = useRef(resetVersion);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- option selection must clear the uncontrolled native input even when the draft stays empty
  useEffect(() => {
    if (previous.current === resetVersion) return;
    previous.current = resetVersion;
    inputRef.current?.clear();
  }, [inputRef, resetVersion]);
}
