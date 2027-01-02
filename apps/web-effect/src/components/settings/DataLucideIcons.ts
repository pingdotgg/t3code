import type * as Html from "effect/ui/html/Html";
import { FolderCode } from "lucide";

import {
  DEFAULT_PROJECT_LUCIDE_ICON,
  filterProjectLucideIcons,
  LucideIcon as LucideSvg,
  PROJECT_LUCIDE_ICON_NAMES,
  projectLucideIcon,
} from "../../ui/index.ts";

// The project-icon picker's Lucide set, from src/ui/projectIcons.ts (real `lucide` data).

export const LUCIDE_PROJECT_ICON_NAMES: ReadonlyArray<string> = PROJECT_LUCIDE_ICON_NAMES;
export const DEFAULT_LUCIDE_PROJECT_ICON = DEFAULT_PROJECT_LUCIDE_ICON;
export const filterLucideIconNames = filterProjectLucideIcons;

/** The icon for a Lucide name; names outside the picker's set draw `folder-code`, as apps/web. */
export const LucideIcon = <M>(h: Html.H<M>, name: string, size = 14) =>
  LucideSvg(h, projectLucideIcon(name) ?? FolderCode, { size });
