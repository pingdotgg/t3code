import type { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { BookmarkIcon } from "lucide-react";

import { useComposerHandleContext } from "../composerHandleContext";
import { usePromptLibrary } from "../state/promptLibrary";
import {
  ADDON_ICON_CLASS,
  ITEM_ICON_CLASS,
  type CommandPaletteSubmenuItem,
} from "./CommandPalette.logic";
import { stackedThreadToast, toastManager } from "./ui/toast";

/** Inserts a saved prompt into the open composer; absent when the environment has none. */
export function useCommandPaletteSavedPromptsItem(
  environmentId: EnvironmentId | null,
): CommandPaletteSubmenuItem | null {
  const gt = useGT();
  const { prompts } = usePromptLibrary(environmentId);
  const composerHandleRef = useComposerHandleContext();
  if (prompts.length === 0) return null;
  return {
    kind: "submenu",
    value: "action:insert-saved-prompt",
    searchTerms: ["insert saved prompt", "prompts", "template", "snippet"],
    title: gt`Insert saved prompt`,
    icon: <BookmarkIcon className={ITEM_ICON_CLASS} />,
    addonIcon: <BookmarkIcon className={ADDON_ICON_CLASS} />,
    groups: [
      {
        value: "saved-prompts",
        label: gt`Saved prompts`,
        items: prompts.map((prompt) => ({
          kind: "action",
          value: `saved-prompt:${prompt.id}`,
          title: prompt.name,
          description: prompt.text.trim().split("\n", 1)[0],
          searchTerms: [prompt.name, prompt.text],
          icon: <BookmarkIcon className={ITEM_ICON_CLASS} />,
          run: async () => {
            if (composerHandleRef?.current?.insertSavedPrompt(prompt.text)) return;
            toastManager.add(
              stackedThreadToast({
                type: "info",
                title: gt`Open a chat to insert a prompt`,
              }),
            );
          },
        })),
      },
    ],
  };
}
