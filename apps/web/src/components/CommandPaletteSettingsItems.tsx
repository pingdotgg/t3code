import { useLocation, useNavigate } from "@tanstack/react-router";
import { composerRequiresModifier } from "@t3tools/client-runtime/composer-shortcut-context";
import { useAtomValue } from "@effect/atom-react";
import { mSource, useMessages } from "gt-react";
import { SettingsIcon } from "lucide-react";

import { useClientSettings } from "../hooks/useSettings";
import { shortcutContextForCommand } from "../keybindings";
import { primaryServerKeybindingsAtom } from "../state/server";
import { ITEM_ICON_CLASS, type CommandPaletteActionItem } from "./CommandPalette.logic";
import {
  settingsForThisPlatform,
  SETTINGS_NAV_LABELS,
  SETTINGS_SECTION_LABELS,
} from "./settings/settingsSearch";
import { useAvailableSettingsSearchItems } from "./settings/useAvailableSettingsSearchItems";

const NO_SETTINGS_ITEMS: ReadonlyArray<CommandPaletteActionItem> = [];

/**
 * Every setting as a palette row, so settings get the palette's word starts and typo
 * tolerance. Its own hook so the compiler keeps the rows across keystrokes. Only a search
 * lists settings, so opening the palette does not translate them.
 */
export function useCommandPaletteSettingsItems(
  searching: boolean,
): ReadonlyArray<CommandPaletteActionItem> {
  const messages = useMessages();
  const navigate = useNavigate();
  const pathname = useLocation({ select: (location) => location.pathname });
  const availableSettingsSearchItems = useAvailableSettingsSearchItems();
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const requiresModifier = useClientSettings((settings) =>
    composerRequiresModifier(settings.sendShortcut, ""),
  );
  if (!searching) return NO_SETTINGS_ITEMS;
  return settingsForThisPlatform(availableSettingsSearchItems).map((item) => ({
    kind: "action",
    value: `setting:${item.id}`,
    splitTarget: {
      kind: "settings",
      section: item.to.replace(/^\/settings\/?/, "") || "general",
    },
    // Matches the English and the displayed language, like the settings search.
    searchTerms: [
      item.title,
      SETTINGS_SECTION_LABELS[item.to],
      SETTINGS_NAV_LABELS[item.to],
      ...(item.searchTerms ?? []),
    ].flatMap((term) => [messages(term), mSource(term)]),
    title: messages(item.title),
    // The group is already headed "Settings"; the row names only its section.
    description: messages(SETTINGS_SECTION_LABELS[item.to]),
    ...(item.secondary ? { secondary: true } : {}),
    ...(item.keybindingCommand
      ? {
          shortcutCommand: item.keybindingCommand,
          shortcutContext: shortcutContextForCommand(keybindings, item.keybindingCommand, {
            context: { composerRequiresModifier: requiresModifier },
          }),
        }
      : {}),
    icon: <SettingsIcon className={ITEM_ICON_CLASS} />,
    run: async () => {
      await navigate({
        to: item.to,
        hash: item.targetId ?? item.id,
        replace: pathname === item.to,
        hashScrollIntoView: false,
      });
    },
  }));
}
