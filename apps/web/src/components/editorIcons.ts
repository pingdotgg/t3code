import type {
  EditorId,
  PluginEditorDescriptor,
  PluginId,
  PluginRelativeIconPath,
} from "@t3tools/contracts";
import { Code2Icon, FolderClosedIcon } from "lucide-react";

import { isMacPlatform, isWindowsPlatform } from "~/lib/utils";
import {
  AntigravityIcon,
  CursorIcon,
  DevinIcon,
  FileExplorerIcon,
  FinderIcon,
  type Icon,
  KiroIcon,
  TraeIcon,
  VisualStudioCode,
  VisualStudioCodeInsiders,
  VSCodium,
  Zed,
} from "./Icons";
import {
  AquaIcon,
  CLionIcon,
  DataGripIcon,
  DataSpellIcon,
  GoLandIcon,
  IntelliJIdeaIcon,
  PhpStormIcon,
  PyCharmIcon,
  RiderIcon,
  RubyMineIcon,
  RustRoverIcon,
  WebStormIcon,
} from "./JetBrainsIcons";

export interface EditorIconOption {
  readonly Icon: Icon;
  readonly value: EditorId;
  readonly kind: "brand" | "generic";
  readonly pluginId?: PluginId;
  readonly iconRelativePath?: PluginRelativeIconPath;
}

/** Editor logos in picker order. */
export function editorIconOptions(
  platform: string,
  pluginEditors: ReadonlyArray<PluginEditorDescriptor> = [],
): ReadonlyArray<EditorIconOption> {
  const builtInOptions: ReadonlyArray<EditorIconOption> = [
    {
      Icon: CursorIcon,
      value: "cursor",
      kind: "brand",
    },
    {
      Icon: TraeIcon,
      value: "trae",
      kind: "brand",
    },
    {
      Icon: KiroIcon,
      value: "kiro",
      kind: "brand",
    },
    {
      Icon: VisualStudioCode,
      value: "vscode",
      kind: "brand",
    },
    {
      Icon: VisualStudioCodeInsiders,
      value: "vscode-insiders",
      kind: "brand",
    },
    {
      Icon: VSCodium,
      value: "vscodium",
      kind: "brand",
    },
    {
      Icon: Zed,
      value: "zed",
      kind: "brand",
    },
    {
      Icon: AntigravityIcon,
      value: "antigravity",
      kind: "brand",
    },
    {
      Icon: DevinIcon,
      value: "devin",
      kind: "brand",
    },
    {
      Icon: IntelliJIdeaIcon,
      value: "idea",
      kind: "brand",
    },
    {
      Icon: AquaIcon,
      value: "aqua",
      kind: "brand",
    },
    {
      Icon: CLionIcon,
      value: "clion",
      kind: "brand",
    },
    {
      Icon: DataGripIcon,
      value: "datagrip",
      kind: "brand",
    },
    {
      Icon: DataSpellIcon,
      value: "dataspell",
      kind: "brand",
    },
    {
      Icon: GoLandIcon,
      value: "goland",
      kind: "brand",
    },
    {
      Icon: PhpStormIcon,
      value: "phpstorm",
      kind: "brand",
    },
    {
      Icon: PyCharmIcon,
      value: "pycharm",
      kind: "brand",
    },
    {
      Icon: RiderIcon,
      value: "rider",
      kind: "brand",
    },
    {
      Icon: RubyMineIcon,
      value: "rubymine",
      kind: "brand",
    },
    {
      Icon: RustRoverIcon,
      value: "rustrover",
      kind: "brand",
    },
    {
      Icon: WebStormIcon,
      value: "webstorm",
      kind: "brand",
    },
    {
      Icon: isMacPlatform(platform)
        ? FinderIcon
        : isWindowsPlatform(platform)
          ? FileExplorerIcon
          : FolderClosedIcon,
      value: "file-manager",
      kind: isMacPlatform(platform) || isWindowsPlatform(platform) ? "brand" : "generic",
    },
  ];
  if (pluginEditors.length === 0) return builtInOptions;
  const builtInIds = new Set(builtInOptions.map((option) => option.value));
  const pluginOptions: Array<EditorIconOption> = [];
  for (const editor of pluginEditors) {
    if (builtInIds.has(editor.id)) continue;
    pluginOptions.push({
      Icon: Code2Icon,
      value: editor.id,
      kind: "generic",
      pluginId: editor.pluginId,
      ...(editor.iconRelativePath === undefined
        ? {}
        : { iconRelativePath: editor.iconRelativePath }),
    });
  }
  return pluginOptions.length === 0 ? builtInOptions : [...builtInOptions, ...pluginOptions];
}
