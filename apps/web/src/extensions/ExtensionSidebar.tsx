import { useLocale } from "gt-react";

import { ExtensionHostProvider, useExtensionAvailable } from "./ExtensionHostProvider";
import { translateExtensionMessage, useWebExtension } from "./webExtension";

/** The extension mode's label in the current locale, or null while the mode is not available. */
export function useExtensionModeLabel(): string | null {
  const locale = useLocale();
  const available = useExtensionAvailable();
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
