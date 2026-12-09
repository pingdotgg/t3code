import { useAtomValue } from "@effect/atom-react";
import { useAtomCommand } from "../../state/use-atom-command";
import { AsyncResult } from "effect/reactivity";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";

export function useDiffWhitespacePreference() {
  const result = useAtomValue(mobilePreferencesAtom);
  const save = useAtomCommand(saveMobilePreferences);
  const ignoreWhitespace = AsyncResult.isSuccess(result)
    ? result.value.diffIgnoreWhitespace === true
    : false;
  return {
    ignoreWhitespace,
    setIgnoreWhitespace: (value: boolean) => save({ diffIgnoreWhitespace: value }),
  };
}
