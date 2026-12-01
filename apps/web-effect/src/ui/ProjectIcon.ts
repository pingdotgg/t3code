import type { Html } from "@effect/ui/html";
import type { ProjectIconOverride } from "@t3tools/contracts";

import { FolderCode } from "lucide";

import { withBaseClass } from "./internal.ts";
import { LucideIcon, type LucideIconNode } from "./Lucide.ts";
import { PROJECT_ICON_COLOR_CLASSES } from "./palettes.ts";
import { projectLucideIcon } from "./projectIcons.ts";

// Draws a project's icon override: a Lucide icon by name, an emoji, or a monogram, in the
// project's colour; with none, a monogram from the title. Lucide names resolve through the
// picker's bundled set (`projectIcons.ts`) unless `lucide` overrides the lookup; unknown names
// draw `folder-code`, as apps/web's ProjectFavicon does.

export type { LucideIconNode };

export { PROJECT_ICON_COLOR_CLASSES };

/** The first letter of the first two words of a title, as apps/web's monogram fallback. */
export const projectMonogram = (title: string): string => {
  const words = title
    .trim()
    .split(/[\s_.-]+/u)
    .filter((word) => word.length > 0);
  const letters = words.slice(0, 2).map((word) => Array.from(word)[0] ?? "");
  return letters.join("").toUpperCase() || "?";
};

export const ProjectIcon = <M>(
  h: Html.H<M>,
  options: {
    readonly title: string;
    readonly icon: ProjectIconOverride | null | undefined;
    readonly size?: number | undefined;
    readonly lucide?: ((name: string) => LucideIconNode | undefined) | undefined;
  },
) => {
  const size = options.size ?? 16;
  const icon = options.icon;
  const box = withBaseClass(
    h.span
      .attr("data-slot", "project-icon")
      .attr("aria-hidden", "true")
      .attr("style", `width:${size}px;height:${size}px`),
    "inline-flex shrink-0 items-center justify-center rounded-[25%] leading-none",
  );
  if (icon?.kind === "emoji") {
    return box.children(
      h.span.attr("style", `font-size:${Math.round(size * 0.85)}px`).children(icon.emoji),
    );
  }
  if (icon?.kind === "lucide") {
    const node = (options.lucide ?? projectLucideIcon)(icon.name) ?? FolderCode;
    return box
      .class(PROJECT_ICON_COLOR_CLASSES[icon.color])
      .children(LucideIcon(h, node, { size }));
  }
  const text = icon?.kind === "monogram" ? icon.text : projectMonogram(options.title);
  return box
    .class(
      "bg-current/14 font-mono font-bold",
      icon?.kind === "monogram" ? PROJECT_ICON_COLOR_CLASSES[icon.color] : "text-muted-foreground",
    )
    .attr(
      "style",
      `width:${size}px;height:${size}px;font-size:${Math.max(7, Math.round(size * (text.length > 1 ? 0.42 : 0.55)))}px`,
    )
    .children(text);
};
