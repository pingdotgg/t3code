import { getMessages, msg } from "gt-react";

import { getClientSettings, updateClientSettings } from "../../hooks/useSettings";

import { toastManager } from "../ui/toast";

export async function toggleComposerVimMode(): Promise<void> {
  const enabled = !getClientSettings().composerVimMode;
  void updateClientSettings({ composerVimMode: enabled });
  const m = await getMessages();
  toastManager.add({
    id: "composer-vim-mode",
    title: m(enabled ? msg("Vim mode on") : msg("Vim mode off")),
    timeout: 1500,
  });
}
