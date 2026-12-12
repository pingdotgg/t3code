import { isWindowsPlatform } from "@t3tools/client-runtime/state/projects";
import { isMacPlatform } from "@t3tools/shared/keybindings";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";

/** apps/web's getLocalFileManagerName: what the OS calls its file manager. */
export function localFileManagerName(m: M): string {
  const platform = typeof navigator === "undefined" ? "" : navigator.platform;
  if (isMacPlatform(platform)) return "Finder";
  if (isWindowsPlatform(platform)) {
    return m(msg({ context: "the Windows file manager app" })`File Explorer`);
  }
  return m(msg({ context: "the Linux file manager app" })`Files`);
}
