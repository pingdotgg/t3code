import { useGT } from "gt-react";
import { CheckIcon, LayersIcon } from "lucide-react";

import { selectSidebarProfile, useSidebarProfilesStore } from "../sidebarProfilesStore";
import {
  ADDON_ICON_CLASS,
  ITEM_ICON_CLASS,
  type CommandPaletteSubmenuItem,
} from "./CommandPalette.logic";
import { SidebarProfileIcon } from "./sidebar/SidebarProfileIcon";

export function useCommandPaletteProfileItems(): CommandPaletteSubmenuItem | null {
  const gt = useGT();
  const profiles = useSidebarProfilesStore((store) => store.profiles);
  const activeId = useSidebarProfilesStore((store) => store.activeProfileId);
  if (profiles.length === 0) return null;
  const title = gt`Switch profile`;
  return {
    kind: "submenu",
    value: "action:switch-profile",
    title,
    searchTerms: ["switch profile", "workspace", "projects"],
    icon: <LayersIcon className={ITEM_ICON_CLASS} />,
    addonIcon: <LayersIcon className={ADDON_ICON_CLASS} />,
    groups: [
      {
        value: "profiles",
        label: title,
        items: [null, ...profiles].map((profile) => {
          const id = profile?.id ?? null;
          const name = profile?.name ?? gt`All projects`;
          return {
            kind: "action",
            value: id === null ? "profile:all" : `profile:id:${id}`,
            title: name,
            searchTerms: [name, "profile"],
            icon: (
              <span className="grid size-5 place-items-center">
                <SidebarProfileIcon profile={profile} />
              </span>
            ),
            titleTrailingContent: id === activeId ? <CheckIcon className="size-3.5" /> : null,
            run: async () => selectSidebarProfile(id),
          };
        }),
      },
    ],
  };
}
