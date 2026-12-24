import type { Marked } from "@t3tools/client-runtime/errors";
import type { ProjectScriptIcon } from "@t3tools/contracts/project";
import type * as Html from "effect/ui/html/Html";
import { msg } from "gt-i18n";
import { Bug, FlaskConical, Hammer, ListChecks, Play, Wrench } from "lucide";

import { LucideIcon as LucideSvg, type LucideIconNode } from "../ui/index.ts";

export const SCRIPT_ICON_LABELS: Record<ProjectScriptIcon, Marked> = {
  play: msg({ context: "icon name, play symbol" })`Play`,
  test: msg("Test"),
  lint: msg("Lint"),
  configure: msg("Configure"),
  build: msg("Build"),
  debug: msg("Debug"),
};

const SCRIPT_ICON_NODES: Record<ProjectScriptIcon, LucideIconNode> = {
  play: Play,
  test: FlaskConical,
  lint: ListChecks,
  configure: Wrench,
  build: Hammer,
  debug: Bug,
};

/** apps/web's ScriptIcon. */
export const ScriptIcon = <M>(h: Html.H<M>, icon: ProjectScriptIcon, size = 14) =>
  LucideSvg(h, SCRIPT_ICON_NODES[icon], { size });
