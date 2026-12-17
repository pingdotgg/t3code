import { useLocale } from "gt-react";
import { PuzzleIcon } from "lucide-react";

import { cn } from "../lib/utils";
import { SidebarMenu, SidebarMenuButton, SidebarMenuItem } from "../components/ui/sidebar";
import { ExtensionHostProvider } from "./ExtensionHostProvider";
import { useExtensionModeLabel } from "./ExtensionSidebar";
import { translateExtensionMessage, useWebExtension } from "./webExtension";

export const EXTENSION_SETTINGS_PATH = "/settings/extension";

/** The Settings nav entry for the extension's own page; absent without settings sections. */
export function ExtensionSettingsNavItem({
  active,
  labelHidden,
  onSelect,
}: {
  readonly active: boolean;
  readonly labelHidden: boolean;
  readonly onSelect: () => void;
}) {
  const label = useExtensionModeLabel();
  const extension = useWebExtension();
  if (label === null || (extension?.settingsSections.length ?? 0) === 0) return null;
  const Icon = extension?.mode?.icon ?? PuzzleIcon;
  return (
    <SidebarMenu>
      <SidebarMenuItem>
        <SidebarMenuButton
          data-settings-section={EXTENSION_SETTINGS_PATH}
          aria-current={active ? "page" : undefined}
          isActive={active}
          onClick={onSelect}
        >
          <Icon />
          <span className={cn("truncate", labelHidden && "max-md:sr-only")}>{label}</span>
        </SidebarMenuButton>
      </SidebarMenuItem>
    </SidebarMenu>
  );
}

/** The extension's settings sections, one after another. */
export function ExtensionSettingsPage() {
  const locale = useLocale();
  const label = useExtensionModeLabel();
  const extension = useWebExtension();
  if (label === null || extension === null) return null;
  const { catalogs } = extension;
  return (
    <ExtensionHostProvider>
      <div className="flex flex-col gap-6 p-6">
        <h1 className="font-semibold text-lg">{label}</h1>
        {extension.settingsSections.map((section) => {
          const Section = section.component;
          return (
            <section key={section.id} className="flex flex-col gap-2">
              <h2 className="font-medium text-sm">
                {translateExtensionMessage(catalogs, locale, section.label)}
              </h2>
              <Section />
            </section>
          );
        })}
      </div>
    </ExtensionHostProvider>
  );
}
