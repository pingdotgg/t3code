import { useMemo, useState } from "react";
import {
  collectComposerEditorInlineTokens,
  composerSkillLabels,
  type ComposerSkill,
} from "../lib/composerContext";

/** Confirmed inline tokens shared by the native iOS and Android composer editors. */
export function useComposerEditorInlineTokens(value: string, skills: ReadonlyArray<ComposerSkill>) {
  const skillLabels = useMemo(() => composerSkillLabels(skills), [skills]);
  // Tokens advance from the previous committed value; render-phase state keeps
  // an abandoned render from leaking a trailing token into the next one.
  const [confirmedTokens, setConfirmedTokens] = useState(() => ({
    value,
    skillLabels,
    tokens: collectComposerEditorInlineTokens(value, skillLabels),
  }));
  let tokens = confirmedTokens.tokens;
  if (confirmedTokens.value !== value || confirmedTokens.skillLabels !== skillLabels) {
    tokens = collectComposerEditorInlineTokens(value, skillLabels, confirmedTokens.tokens);
    setConfirmedTokens({ value, skillLabels, tokens });
  }
  return { skillLabels, tokens };
}
