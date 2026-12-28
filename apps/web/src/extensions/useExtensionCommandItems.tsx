import { useRouter } from "@tanstack/react-router";
import { useLocale } from "gt-react";
import { PuzzleIcon } from "lucide-react";

import { ITEM_ICON_CLASS, type CommandPaletteActionItem } from "../components/CommandPalette.logic";
import { openTargetBeside } from "../components/split/openInSplit";
import { hrefToPaneTarget } from "../components/split/paneTargets";
import { SIGN_IN_PATH, useExtensionVisibility } from "./ExtensionHostProvider";
import {
  translateExtensionMessage,
  useWebExtension,
  visibleExtensionCommands,
} from "./webExtension";

const NO_ITEMS: ReadonlyArray<CommandPaletteActionItem> = [];

/** The extension's commands the person may use, as palette rows, while its server runs it. */
export function useExtensionCommandItems(): ReadonlyArray<CommandPaletteActionItem> {
  const router = useRouter();
  const locale = useLocale();
  const visible = useExtensionVisibility();
  const extension = useWebExtension();
  const allowed = visibleExtensionCommands(extension, visible);
  if (extension === null || allowed.length === 0) return NO_ITEMS;
  const { catalogs, id } = extension;
  const navigate = (path: string) => router.history.push(path);
  const navigation = {
    navigate,
    openInPane: (path: string) => {
      const target = hrefToPaneTarget(path);
      if (target === null || !openTargetBeside(target)) navigate(path);
    },
    openSignIn: () => navigate(SIGN_IN_PATH),
  };
  return allowed.map((command) => {
    const title = translateExtensionMessage(catalogs, locale, command.label);
    const Icon = command.icon ?? PuzzleIcon;
    return {
      kind: "action",
      value: `extension:${id}:${command.id}`,
      searchTerms: [
        title,
        translateExtensionMessage(catalogs, "en", command.label),
        ...(command.keywords ?? []),
      ],
      title,
      icon: <Icon className={ITEM_ICON_CLASS} />,
      run: async () => {
        command.run(navigation);
      },
    };
  });
}
