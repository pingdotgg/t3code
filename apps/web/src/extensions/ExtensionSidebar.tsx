import { useLocale } from "gt-react";

import { ExtensionHostProvider, useExtensionVisibility } from "./ExtensionHostProvider";
import { translateExtensionMessage, useWebExtension } from "./webExtension";

/** Whether to show the extension's mode: it runs here, and the person may open some of it. */
export function useExtensionModeAvailable(): boolean {
  return useExtensionVisibility()?.mode === true;
}

/** The extension mode's label in the current locale, or null while the mode is not available. */
export function useExtensionModeLabel(): string | null {
  const locale = useLocale();
  const available = useExtensionModeAvailable();
  const extension = useWebExtension();
  if (!available || extension?.mode == null) return null;
  return translateExtensionMessage(extension.catalogs, locale, extension.mode.label);
}

/** The sidebar body in the extension's mode. */
export function ExtensionSidebar() {
  const label = useExtensionModeLabel();
  const Sidebar = useWebExtension()?.mode?.sidebar;
  if (label === null) return null;
  if (Sidebar === undefined) {
    return <p className="px-2 py-1 text-muted-foreground text-xs">{label}</p>;
  }
  return (
    <ExtensionHostProvider>
      <Sidebar />
    </ExtensionHostProvider>
  );
}
