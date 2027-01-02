import type * as Html from "effect/ui/html/Html";
import type { ProjectIconOverride } from "@t3tools/contracts/project";

import type * as ProjectFavicons from "../../services/ProjectFavicons.ts";
import { ProjectIcon } from "../../ui/index.ts";
import { ProjectAvatar } from "../sidebar/sidebarVisuals.ts";

type Favicons = ProjectFavicons.Favicons;

/** apps/web's ProjectFavicon: the icon override, the checkout's icon file, or a monogram. */
export function projectFavicon<M>(
  h: Html.H<M>,
  project: {
    readonly id: string;
    readonly title: string;
    readonly projectIcon: ProjectIconOverride | null;
  },
  favicons: Favicons,
  size: number,
) {
  if (project.projectIcon !== null) {
    return ProjectIcon(h, { title: project.title, icon: project.projectIcon, size });
  }
  return ProjectAvatar(
    h,
    { title: project.title, icon: null, faviconUrl: favicons[project.id] ?? null },
    size,
  );
}

/** A stable key for a target list, so a subscription restarts only when the list changes. */
export const faviconTargetsKey = (targets: ReadonlyArray<ProjectFavicons.FaviconTarget>) =>
  targets
    .map(
      ({ id, environmentId, cwd, faviconPath }) =>
        `${environmentId}:${id}=${cwd}${faviconPath ? `#${faviconPath}` : ""}`,
    )
    .join("|");
