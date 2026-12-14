import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import { ProjectIconColor, type ProjectIconOverride } from "@t3tools/contracts";
import { isProjectFaviconFallbackUrl } from "@t3tools/shared/projectFavicon";
import { projectMonogram } from "@t3tools/shared/projectMonogram";
import type { AppSymbolName } from "../components/ui/AppSymbol";

export type ProjectIconGlyph =
  | { readonly kind: "emoji"; readonly emoji: string }
  | { readonly kind: "monogram"; readonly text: string; readonly color: ProjectIconColor };

/** Hermes lacks Intl.Segmenter; fold combining marks into base characters instead. */
export function countGlyphs(text: string): number {
  return Array.from(text.replace(/\p{M}/gu, "")).length;
}

function projectMonogramColor(projectName: string): ProjectIconColor {
  // Same mapping as en-US, but Hermes on Android routes the locale-aware call through Java (~5 ms each).
  const seed = projectName.normalize("NFKC").trim().toLowerCase() || "project";
  let index = 0;
  for (const glyph of seed) {
    index = (index * 31 + (glyph.codePointAt(0) ?? 0)) % ProjectIconColor.literals.length;
  }
  return ProjectIconColor.literals[index] ?? "blue";
}

export function projectAutoMonogram(projectTitle: string): ProjectIconGlyph | null {
  if (!projectTitle.trim()) return null;
  return {
    kind: "monogram",
    text: projectMonogram(projectTitle),
    color: projectMonogramColor(projectTitle),
  };
}

export function resolveProjectIconGlyph(
  projectIcon: ProjectIconOverride | null | undefined,
  projectTitle: string,
): ProjectIconGlyph | null {
  switch (projectIcon?.kind) {
    case "emoji":
      return { kind: "emoji", emoji: projectIcon.emoji };
    case "monogram":
      return { kind: "monogram", text: projectIcon.text, color: projectIcon.color };
    case "lucide":
      return { kind: "monogram", text: projectMonogram(projectTitle), color: projectIcon.color };
    case undefined:
      return null;
  }
}

const SYMBOL_BY_LUCIDE_NAME: Partial<Record<string, AppSymbolName>> = {
  "message-square-dashed": "text.bubble",
};

export function resolveProjectIconSymbol(
  projectIcon: ProjectIconOverride | null | undefined,
): { readonly name: AppSymbolName; readonly color: ProjectIconColor } | null {
  if (projectIcon?.kind !== "lucide") return null;
  const name = SYMBOL_BY_LUCIDE_NAME[projectIcon.name];
  return name ? { name, color: projectIcon.color } : null;
}

export type ProjectChipIcon = { readonly kind: "favicon"; readonly uri: string } | ProjectIconGlyph;

export function resolveProjectChipIcon(
  project: {
    readonly title: string;
    readonly workspaceRoot: string;
    readonly projectIcon?: ProjectIconOverride | null;
  } | null,
  scratchWorkspaceRoot: string | null | undefined,
  faviconUrl: () => string | null,
): ProjectChipIcon | null {
  if (!project || isScratchProject(project, scratchWorkspaceRoot)) return null;
  const glyph = resolveProjectIconGlyph(project.projectIcon, project.title);
  if (glyph) return glyph;
  const url = faviconUrl();
  if (url && !isProjectFaviconFallbackUrl(url)) return { kind: "favicon", uri: url };
  return projectAutoMonogram(project.title);
}

const PROJECT_ICON_COLOR_CLASSES: Record<
  ProjectIconColor,
  {
    readonly text: string;
    readonly tint: string;
    readonly background: string;
    readonly border: string;
    readonly dot: string;
  }
> = {
  gray: {
    text: "text-gray-500",
    tint: "accent-gray-500",
    background: "bg-gray-500/15",
    border: "border-gray-500",
    dot: "bg-gray-500",
  },
  red: {
    text: "text-red-500",
    tint: "accent-red-500",
    background: "bg-red-500/15",
    border: "border-red-500",
    dot: "bg-red-500",
  },
  orange: {
    text: "text-orange-500",
    tint: "accent-orange-500",
    background: "bg-orange-500/15",
    border: "border-orange-500",
    dot: "bg-orange-500",
  },
  amber: {
    text: "text-amber-500",
    tint: "accent-amber-500",
    background: "bg-amber-500/15",
    border: "border-amber-500",
    dot: "bg-amber-500",
  },
  yellow: {
    text: "text-yellow-500",
    tint: "accent-yellow-500",
    background: "bg-yellow-500/15",
    border: "border-yellow-500",
    dot: "bg-yellow-500",
  },
  lime: {
    text: "text-lime-500",
    tint: "accent-lime-500",
    background: "bg-lime-500/15",
    border: "border-lime-500",
    dot: "bg-lime-500",
  },
  green: {
    text: "text-green-500",
    tint: "accent-green-500",
    background: "bg-green-500/15",
    border: "border-green-500",
    dot: "bg-green-500",
  },
  emerald: {
    text: "text-emerald-500",
    tint: "accent-emerald-500",
    background: "bg-emerald-500/15",
    border: "border-emerald-500",
    dot: "bg-emerald-500",
  },
  teal: {
    text: "text-teal-500",
    tint: "accent-teal-500",
    background: "bg-teal-500/15",
    border: "border-teal-500",
    dot: "bg-teal-500",
  },
  cyan: {
    text: "text-cyan-500",
    tint: "accent-cyan-500",
    background: "bg-cyan-500/15",
    border: "border-cyan-500",
    dot: "bg-cyan-500",
  },
  sky: {
    text: "text-sky-500",
    tint: "accent-sky-500",
    background: "bg-sky-500/15",
    border: "border-sky-500",
    dot: "bg-sky-500",
  },
  blue: {
    text: "text-blue-500",
    tint: "accent-blue-500",
    background: "bg-blue-500/15",
    border: "border-blue-500",
    dot: "bg-blue-500",
  },
  indigo: {
    text: "text-indigo-500",
    tint: "accent-indigo-500",
    background: "bg-indigo-500/15",
    border: "border-indigo-500",
    dot: "bg-indigo-500",
  },
  violet: {
    text: "text-violet-500",
    tint: "accent-violet-500",
    background: "bg-violet-500/15",
    border: "border-violet-500",
    dot: "bg-violet-500",
  },
  purple: {
    text: "text-purple-500",
    tint: "accent-purple-500",
    background: "bg-purple-500/15",
    border: "border-purple-500",
    dot: "bg-purple-500",
  },
  fuchsia: {
    text: "text-fuchsia-500",
    tint: "accent-fuchsia-500",
    background: "bg-fuchsia-500/15",
    border: "border-fuchsia-500",
    dot: "bg-fuchsia-500",
  },
  pink: {
    text: "text-pink-500",
    tint: "accent-pink-500",
    background: "bg-pink-500/15",
    border: "border-pink-500",
    dot: "bg-pink-500",
  },
  rose: {
    text: "text-rose-500",
    tint: "accent-rose-500",
    background: "bg-rose-500/15",
    border: "border-rose-500",
    dot: "bg-rose-500",
  },
};

export function projectIconColorClassNames(color: ProjectIconColor) {
  return PROJECT_ICON_COLOR_CLASSES[color];
}
