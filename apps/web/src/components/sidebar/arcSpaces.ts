import type { ProjectIconColor } from "@t3tools/contracts";
import { msg } from "gt-react";
import type { SidebarProjectSnapshot } from "~/sidebarProjectGrouping";
import { deriveProjectIdentity } from "~/projectIdentity";

const ARC_SPACE_COLOR_IDS = [
  "grey",
  "blue",
  "red",
  "yellow",
  "green",
  "pink",
  "purple",
  "cyan",
] as const;

export type ArcSpaceColorId = (typeof ARC_SPACE_COLOR_IDS)[number];

export interface ArcSpaceColorSpec {
  readonly id: ArcSpaceColorId;
  readonly label: string;
  /** Arcify-inspired base swatch color (used for swatch dot & accents). */
  readonly swatch: string;
  /** Soft pastel tint mixed into the light-mode sidebar surface. */
  readonly lightTint: string;
  /** Atmospheric tint mixed into the dark-mode sidebar surface. */
  readonly darkTint: string;
  /** Accent highlight used for active Space pills, rings, and badges. */
  readonly accent: string;
}

export const ARC_SPACE_COLORS: ReadonlyArray<ArcSpaceColorSpec> = [
  {
    id: "grey",
    label: msg("Grey", { $context: "Arc space color" }),
    swatch: "#9CA3AF",
    lightTint: "#D4D7DD",
    darkTint: "#6B7280",
    accent: "#9CA3AF",
  },
  {
    id: "blue",
    label: msg("Blue", { $context: "Arc space color" }),
    swatch: "#60A5FA",
    lightTint: "#8BB3F3",
    darkTint: "#3B82F6",
    accent: "#60A5FA",
  },
  {
    id: "red",
    label: msg("Red", { $context: "Arc space color" }),
    swatch: "#F87171",
    lightTint: "#FF9E97",
    darkTint: "#EF4444",
    accent: "#F87171",
  },
  {
    id: "yellow",
    label: msg("Yellow", { $context: "Arc space color" }),
    swatch: "#FBBF24",
    lightTint: "#FFE29F",
    darkTint: "#EAB308",
    accent: "#FBBF24",
  },
  {
    id: "green",
    label: msg("Green", { $context: "Arc space color" }),
    swatch: "#34D399",
    lightTint: "#8BDA99",
    darkTint: "#10B981",
    accent: "#34D399",
  },
  {
    id: "pink",
    label: msg("Pink", { $context: "Arc space color" }),
    swatch: "#F472B6",
    lightTint: "#FBAAD7",
    darkTint: "#EC4899",
    accent: "#F472B6",
  },
  {
    id: "purple",
    label: msg("Purple", { $context: "Arc space color" }),
    swatch: "#A78BFA",
    lightTint: "#D6A6FF",
    darkTint: "#8B5CF6",
    accent: "#A78BFA",
  },
  {
    id: "cyan",
    label: msg("Cyan", { $context: "Arc space color" }),
    swatch: "#22D3EE",
    lightTint: "#A5E2EA",
    darkTint: "#06B6D4",
    accent: "#22D3EE",
  },
];

const ARC_SPACE_COLOR_MAP: ReadonlyMap<string, ArcSpaceColorSpec> = new Map(
  ARC_SPACE_COLORS.map((spec) => [spec.id, spec]),
);

const PROJECT_COLOR_TO_ARC_COLOR: Readonly<Record<ProjectIconColor, ArcSpaceColorId>> = {
  gray: "grey",
  red: "red",
  orange: "red",
  amber: "yellow",
  yellow: "yellow",
  lime: "green",
  green: "green",
  emerald: "green",
  teal: "cyan",
  cyan: "cyan",
  sky: "blue",
  blue: "blue",
  indigo: "blue",
  violet: "purple",
  purple: "purple",
  fuchsia: "pink",
  pink: "pink",
  rose: "pink",
};

export function isArcSpaceColorId(value: string | undefined | null): value is ArcSpaceColorId {
  return typeof value === "string" && ARC_SPACE_COLOR_MAP.has(value);
}

function getArcSpaceColorSpec(id: ArcSpaceColorId): ArcSpaceColorSpec {
  return ARC_SPACE_COLOR_MAP.get(id) ?? ARC_SPACE_COLORS[0]!;
}

/**
 * Resolve the Arc Space color for a project group:
 * 1. Explicit per-space color chosen by the user in the Space swatch picker.
 * 2. Project's configured `projectIcon.color` if present.
 * 3. Deterministic fallback derived from the project's display name.
 */
export function resolveArcSpaceColor(
  group: Pick<SidebarProjectSnapshot, "projectKey" | "displayName" | "projectIcon">,
  customColorsByKey: Readonly<Record<string, string>>,
): ArcSpaceColorSpec {
  const custom = customColorsByKey[group.projectKey];
  if (isArcSpaceColorId(custom)) {
    return getArcSpaceColorSpec(custom);
  }
  const iconColor =
    group.projectIcon && "color" in group.projectIcon ? group.projectIcon.color : undefined;
  if (iconColor && iconColor in PROJECT_COLOR_TO_ARC_COLOR) {
    return getArcSpaceColorSpec(PROJECT_COLOR_TO_ARC_COLOR[iconColor]);
  }
  const derived = deriveProjectIdentity(group.displayName).color;
  return getArcSpaceColorSpec(PROJECT_COLOR_TO_ARC_COLOR[derived] ?? "blue");
}

/**
 * Pick which Space should be active in Arc Spaces mode:
 * - If user explicitly selected a Space (`chosenScopeKeys` has entries), use the first one.
 * - If user explicitly chose "All Spaces" (`explicitAll`), return `null` (overview).
 * - Otherwise, prefer the project Space of the currently viewed thread, or the first Space.
 */
export function resolveActiveArcSpaceKey(input: {
  readonly spaces: ReadonlyArray<Pick<SidebarProjectSnapshot, "projectKey" | "memberProjectRefs">>;
  readonly chosenScopeKeys: readonly string[];
  readonly explicitAll: boolean;
  readonly activeThreadProjectKey: string | null;
}): string | null {
  const { spaces, chosenScopeKeys, explicitAll, activeThreadProjectKey } = input;
  if (spaces.length === 0) return null;

  const validKeys = new Set(spaces.map((space) => space.projectKey));
  for (const key of chosenScopeKeys) {
    if (validKeys.has(key)) return key;
  }

  if (explicitAll) return null;

  if (activeThreadProjectKey) {
    const owner = spaces.find((space) =>
      space.memberProjectRefs.some(
        (ref) => `${ref.environmentId}:${ref.projectId}` === activeThreadProjectKey,
      ),
    );
    if (owner) return owner.projectKey;
  }

  return spaces[0]!.projectKey;
}

/**
 * Cycle to the previous or next Space key (wrapping cleanly around).
 * When currently in "All" (`null`), `next` goes to the first Space and `previous` goes to the last.
 */
export function cycleArcSpaceKey(
  spaceKeys: readonly string[],
  activeSpaceKey: string | null,
  direction: "previous" | "next",
): string | null {
  if (spaceKeys.length === 0) return null;
  if (activeSpaceKey === null) {
    return direction === "next"
      ? (spaceKeys[0] ?? null)
      : (spaceKeys[spaceKeys.length - 1] ?? null);
  }
  const index = spaceKeys.indexOf(activeSpaceKey);
  if (index === -1) return spaceKeys[0] ?? null;
  const delta = direction === "next" ? 1 : -1;
  const nextIndex = (index + delta + spaceKeys.length) % spaceKeys.length;
  return spaceKeys[nextIndex] ?? null;
}

export function reorderArcSpaces(
  spaces: ReadonlyArray<Pick<SidebarProjectSnapshot, "projectKey">>,
  draggedKey: string,
  targetKey: string,
): string[] {
  const keys = spaces.map((space) => space.projectKey);
  const fromIndex = keys.indexOf(draggedKey);
  const targetIndex = keys.indexOf(targetKey);
  if (fromIndex < 0 || targetIndex < 0 || fromIndex === targetIndex) return keys;
  const [dragged] = keys.splice(fromIndex, 1);
  keys.splice(keys.indexOf(targetKey), 0, dragged!);
  return keys;
}

/**
 * Find the Space key that owns a given `environmentId:projectId` pair.
 */
export function findSpaceKeyForMemberProject(
  spaces: ReadonlyArray<Pick<SidebarProjectSnapshot, "projectKey" | "memberProjectRefs">>,
  memberProjectKey: string | null,
): string | null {
  if (!memberProjectKey) return null;
  const match = spaces.find((space) =>
    space.memberProjectRefs.some(
      (ref) => `${ref.environmentId}:${ref.projectId}` === memberProjectKey,
    ),
  );
  return match?.projectKey ?? null;
}

export function formatSpaceWorkspacePath(workspaceRoot: string | null | undefined): string | null {
  if (!workspaceRoot) return null;
  return workspaceRoot.replace(/^\/Users\/[^/]+/, "~").replace(/^\/home\/[^/]+/, "~");
}
