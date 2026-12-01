import { isWindowsPlatform } from "@t3tools/client-runtime/state/projects";
import { isMacPlatform } from "@t3tools/shared/keybindings";
import { msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

/** apps/web's getLocalFileManagerName: what the OS calls its file manager. */
export function localFileManagerName(m: MFunctionType): string {
  const platform = typeof navigator === "undefined" ? "" : navigator.platform;
  if (isMacPlatform(platform)) return "Finder";
  if (isWindowsPlatform(platform)) {
    return m(msg("File Explorer", { $context: "the Windows file manager app" }));
  }
  return m(msg("Files", { $context: "the Linux file manager app" }));
}
