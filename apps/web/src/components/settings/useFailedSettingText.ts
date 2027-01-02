import {
  readSettingsTextDrafts,
  withSentTexts,
  withSettingsTextDraft,
} from "@t3tools/client-runtime/settings-text-drafts";
import type { ServerSettings } from "@t3tools/contracts/settings";

import { useSettingsScope } from "./SettingsScopeContext";

/**
 * A text whose save failed stays in its field, for the selection it was typed for. It is shown
 * only: the field still saves nothing until it is edited, and drops the text when it is.
 */
export function useFailedSettingText(setting: keyof ServerSettings, saved: string | null) {
  const { targets, failedTexts, setFailedTexts } = useSettingsScope();
  const id = `${setting}:${targets.map((target) => `${target.environmentId}:${target.projectId}`).join(",")}`;
  return {
    /** Null without one, and once the setting holds a value the text was not typed over. */
    text: readSettingsTextDrafts(failedTexts[id] ?? null, id, { text: saved }).typed("text"),
    /** For the `onFailed` of the save of `text`. */
    keep: (text: string) =>
      setFailedTexts((all) => ({
        ...all,
        [id]: withSentTexts(withSettingsTextDraft(null, id, "text", { text, over: saved }), {
          text,
        }),
      })),
    forget: () =>
      setFailedTexts((all) => {
        if (all[id] === undefined) return all;
        const rest = { ...all };
        delete rest[id];
        return rest;
      }),
  };
}
