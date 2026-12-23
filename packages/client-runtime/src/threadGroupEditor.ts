import {
  ProjectMonogramText,
  sameThreadGroup,
  threadGroupIconOf,
  withThreadGroupIcon,
  type EnvironmentId,
  type ProjectIconColor,
  type ProjectIconOverride,
  type ScopedProjectRef,
  type ThreadGroup,
  type ThreadGroupIcon,
} from "@t3tools/contracts";
import { PROJECT_ICON_COLORS } from "@t3tools/shared/mobileTheme";
import { countProjectMonogramGraphemes, projectMonogram } from "@t3tools/shared/projectMonogram";
import * as Schema from "effect/Schema";
import emojiRegex from "emoji-regex";
import { msg } from "gt-i18n";
import { icons, type Icons } from "lucide";
import { searchIconNames } from "./iconSearch.ts";
import type { EnvironmentThreadShell } from "./state/models.ts";
import { threadGroupEditTargets, threadGroupIcons, threadGroupName } from "./state/threadGroups.ts";

export const groupIconColorLabels = {
  gray: msg({ context: "colour name, project icon colour" })`Gray`,
  red: msg({ context: "colour name, project icon colour" })`Red`,
  orange: msg({ context: "colour name, project icon colour" })`Orange`,
  amber: msg({ context: "colour name, project icon colour" })`Amber`,
  yellow: msg({ context: "colour name, project icon colour" })`Yellow`,
  lime: msg({ context: "colour name, project icon colour" })`Lime`,
  green: msg({ context: "colour name, project icon colour" })`Green`,
  emerald: msg({ context: "colour name, project icon colour" })`Emerald`,
  teal: msg({ context: "colour name, project icon colour" })`Teal`,
  cyan: msg({ context: "colour name, project icon colour" })`Cyan`,
  sky: msg({ context: "colour name, project icon colour" })`Sky`,
  blue: msg({ context: "colour name, project icon colour" })`Blue`,
  indigo: msg({ context: "colour name, project icon colour" })`Indigo`,
  violet: msg({ context: "colour name, project icon colour" })`Violet`,
  purple: msg({ context: "colour name, project icon colour" })`Purple`,
  fuchsia: msg({ context: "colour name, project icon colour" })`Fuchsia`,
  pink: msg({ context: "colour name, project icon colour" })`Pink`,
  rose: msg({ context: "colour name, project icon colour" })`Rose`,
} as const;

const isMonogram = Schema.is(ProjectMonogramText);
const iconsByName: Icons = icons;
const suggestions = [
  "folder-code",
  "bug",
  "git-pull-request",
  "git-branch",
  "terminal",
  "code-xml",
  "list-todo",
  "calendar",
  "kanban",
  "briefcase",
  "target",
  "flag",
  "star",
  "heart",
  "rocket",
  "sparkles",
  "zap",
  "bot",
  "database",
  "server",
  "globe",
  "cloud",
  "layers",
  "blocks",
  "message-square",
  "users",
  "mail",
  "book-open",
  "palette",
  "lightbulb",
];

let iconNames: string[] | undefined;

export function groupIconNames(query: string): ReadonlyArray<string> {
  if (!query.trim()) return suggestions;
  iconNames ??= Object.keys(icons).map((name) =>
    (name.match(/[A-Z][a-z]*|[0-9]+[a-z]*/g) ?? []).join("-").toLowerCase(),
  );
  return searchIconNames(iconNames, query) ?? suggestions;
}

export function groupIconSvg(icon: Extract<ProjectIconOverride, { kind: "lucide" }>) {
  const key = icon.name
    .split("-")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join("");
  const nodes = iconsByName[key] ?? icons.FolderCode;
  const color = PROJECT_ICON_COLORS[icon.color];
  const body = nodes
    .map(([tag, attrs]) => {
      const attributes = Object.entries(attrs)
        .map(([name, value]) => `${name}="${value}"`)
        .join(" ");
      return `<${tag} ${attributes}/>`;
    })
    .join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="${color}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${body.replaceAll("currentColor", color)}</svg>`;
}

export interface ThreadGroupEditorDraft {
  id: string;
  originalName: string;
  originalIcon: ThreadGroupIcon | undefined;
  name: string;
  mode: ProjectIconOverride["kind"] | "project";
  color: ProjectIconColor;
  iconName: string | undefined;
  emoji: string;
  letters: string;
  iconProject: ScopedProjectRef | undefined;
}

export function groupDraft(
  group: ThreadGroup,
  threads: readonly EnvironmentThreadShell[],
): ThreadGroupEditorDraft {
  const { id, name } = group;
  const icon = threadGroupIconOf(group) ?? threadGroupIcons(threads).get(id);
  return {
    id,
    originalName: name,
    originalIcon: icon,
    name,
    mode: icon?.kind ?? "lucide",
    color: icon && icon.kind !== "emoji" && icon.kind !== "project" ? icon.color : "blue",
    iconName: icon?.kind === "lucide" ? icon.name : undefined,
    emoji: icon?.kind === "emoji" ? icon.emoji : "",
    letters: icon?.kind === "monogram" ? icon.text : projectMonogram(name),
    iconProject:
      icon?.kind === "project"
        ? { environmentId: icon.environmentId, projectId: icon.projectId }
        : undefined,
  };
}

/**
 * True when at least one unarchived member of `groupId` lives on a server that supports storing
 * `iconProject`. When false, every member's server would strip `iconProject` on save.
 */
export function threadGroupSupportsProjectIcons(
  groupId: string,
  threads: readonly EnvironmentThreadShell[],
  supportsProjectIcons: (environmentId: EnvironmentId) => boolean,
): boolean {
  return threadGroupEditTargets(threads, groupId).some((thread) =>
    supportsProjectIcons(thread.environmentId),
  );
}

export function threadGroupEdits(
  draft: ThreadGroupEditorDraft,
  threads: readonly EnvironmentThreadShell[],
  options?: {
    /** Whether a member's server stores `iconProject`. Defaults to true when omitted. */
    readonly supportsProjectIcons?: ((environmentId: EnvironmentId) => boolean) | undefined;
  },
) {
  const next = editedThreadGroup(draft);
  if (!next) return [];
  const keepIcon = sameThreadGroup(next, withThreadGroupIcon(next, draft.originalIcon));
  return threadGroupEditTargets(threads, draft.id).flatMap((thread) => {
    const live = thread.group!;
    const name = next.name === draft.originalName ? live.name : next.name;
    // Older servers strip `iconProject` and would also clear any manual icon; leave their icon intact.
    const preserveMemberIcon =
      keepIcon ||
      (next.iconProject !== undefined &&
        options?.supportsProjectIcons !== undefined &&
        !options.supportsProjectIcons(thread.environmentId));
    const group = preserveMemberIcon ? { ...live, name } : { ...next, name };
    return sameThreadGroup(live, group) ? [] : [{ thread, group }];
  });
}

export function editedThreadGroup(draft: ThreadGroupEditorDraft): ThreadGroup | null {
  const name = threadGroupName(draft.name);
  if (!name) return null;
  const { id, mode: kind, color, originalIcon } = draft;
  if (kind === "project") {
    return draft.iconProject ? { id, name, iconProject: draft.iconProject } : { id, name };
  }
  if (kind === "lucide") {
    return draft.iconName
      ? { id, name, icon: { kind, name: draft.iconName, color } }
      : { id, name };
  }
  if (kind === "emoji") {
    const emoji = draft.emoji.trim();
    if (originalIcon?.kind === kind && originalIcon.emoji === emoji)
      return { id, name, icon: originalIcon };
    return emoji.length <= 32 && emojiRegex().exec(emoji)?.[0] === emoji
      ? { id, name, icon: { kind, emoji } }
      : null;
  }
  if (originalIcon?.kind === kind && originalIcon.text === draft.letters)
    return { id, name, icon: { ...originalIcon, color } };
  const text = draft.letters.normalize("NFKC").trim().toUpperCase();
  return isMonogram(text) && countProjectMonogramGraphemes(text) <= 2
    ? { id, name, icon: { kind, text, color } }
    : null;
}
