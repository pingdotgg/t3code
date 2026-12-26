import type { EditorId } from "@t3tools/contracts/editor";
import { isMacPlatform } from "@t3tools/shared/keybindings";

// apps/web OpenInPicker's editor order; the logos themselves are components/editorIcons.ts.

export interface EditorIconOption {
  readonly value: EditorId;
  readonly kind: "brand" | "generic";
}

export const isWindowsPlatform = (platform: string): boolean => /^win(dows)?/i.test(platform);

const EDITOR_ORDER: ReadonlyArray<EditorId> = [
  "cursor",
  "trae",
  "kiro",
  "vscode",
  "vscode-insiders",
  "vscodium",
  "zed",
  "antigravity",
  "devin",
  "idea",
  "aqua",
  "clion",
  "datagrip",
  "dataspell",
  "goland",
  "phpstorm",
  "pycharm",
  "rider",
  "rubymine",
  "rustrover",
  "webstorm",
];

const hasBrandedFileManager = (platform: string) =>
  isMacPlatform(platform) || isWindowsPlatform(platform);

/** Editor logos in apps/web's picker order. */
export const editorIconOptions = (platform: string): ReadonlyArray<EditorIconOption> => [
  ...EDITOR_ORDER.map((value): EditorIconOption => ({ value, kind: "brand" })),
  { value: "file-manager", kind: hasBrandedFileManager(platform) ? "brand" : "generic" },
];
