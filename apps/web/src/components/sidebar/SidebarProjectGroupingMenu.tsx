import type { SidebarProjectGroupingMode } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { LayersIcon } from "lucide-react";

import { PROJECT_GROUPING_MODE_LABELS } from "../../sidebarProjectGrouping";
import { useClientSettings, updateClientSettings } from "../../hooks/useSettings";
import { MenuPopup, MenuRadioGroup, MenuRadioItem, MenuTrigger, Menu } from "../ui/menu";
import { SidebarHeaderIconButton } from "./SidebarThreadHeader";

const GROUPING_MODES: readonly SidebarProjectGroupingMode[] = [
  "separate",
  "repository",
  "repository_path",
];

function isGroupingMode(value: unknown): value is SidebarProjectGroupingMode {
  return GROUPING_MODES.some((mode) => mode === value);
}

export function SidebarProjectGroupingMenu() {
  const gt = useGT();
  const m = useMessages();
  const mode = useClientSettings((settings) => settings.sidebarProjectGroupingMode);
  return (
    <Menu>
      <MenuTrigger render={<SidebarHeaderIconButton label={gt("Project grouping")} />}>
        <LayersIcon />
      </MenuTrigger>
      <MenuPopup align="end" sideOffset={6}>
        <MenuRadioGroup
          value={mode}
          onValueChange={(value) => {
            if (isGroupingMode(value))
              void updateClientSettings({ sidebarProjectGroupingMode: value });
          }}
        >
          {GROUPING_MODES.map((option) => (
            <MenuRadioItem key={option} value={option}>
              {m(PROJECT_GROUPING_MODE_LABELS[option])}
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
      </MenuPopup>
    </Menu>
  );
}
