import type { ProjectIconOverride } from "@t3tools/contracts/project";
import { mSource, msg, type M } from "gt-i18n";

import type { EnvironmentProject } from "./state/models.ts";

const SCRATCH_PROJECT_ICON = {
  kind: "lucide",
  name: "message-square-dashed",
  color: "gray",
} as const satisfies ProjectIconOverride;

export function defaultProjectIcon(project: Pick<EnvironmentProject, "isScratch">) {
  return { faviconPath: null, projectIcon: project.isScratch ? SCRATCH_PROJECT_ICON : null };
}

export function hasDefaultProjectIcon(
  project: Pick<EnvironmentProject, "isScratch" | "faviconPath" | "projectIcon">,
): boolean {
  if (project.faviconPath != null) return false;
  const icon = project.projectIcon ?? null;
  if (!project.isScratch) return icon === null;
  return (
    icon?.kind === "lucide" &&
    icon.name === SCRATCH_PROJECT_ICON.name &&
    icon.color === SCRATCH_PROJECT_ICON.color
  );
}

/** What a settings row says about a project's icon, which it also draws. */
export function projectIconText(
  project: Pick<EnvironmentProject, "isScratch" | "faviconPath" | "projectIcon">,
  resolve: M = mSource,
): string {
  if (hasDefaultProjectIcon(project)) return resolve(msg("Automatic"));
  switch (project.projectIcon?.kind) {
    case "lucide":
      return resolve(msg("Icon"));
    case "emoji":
      return resolve(msg("Emoji"));
    case "monogram":
      return resolve(msg("Monogram"));
    case undefined:
      return project.faviconPath?.split(/[\\/]/).at(-1) ?? "";
  }
}
