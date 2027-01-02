import {
  normalizeThreadGroup,
  sameThreadGroup,
  threadGroupContainsId,
  threadGroupHasCycle,
  threadGroupPath,
  threadGroupRefOf,
  type ThreadGroup,
  type ThreadGroupRef,
} from "@t3tools/contracts/orchestrationV2";
import {
  ProjectMonogramText,
  type ProjectIconColor,
  type ProjectIconOverride,
} from "@t3tools/contracts/project";
import { PROJECT_ICON_COLORS } from "@t3tools/shared/mobileTheme";
import { countProjectMonogramGraphemes, projectMonogram } from "@t3tools/shared/projectMonogram";
import * as Schema from "effect/Schema";
import emojiRegex from "emoji-regex";
import { msg } from "gt-i18n";
import { icons, type Icons } from "lucide";
import { searchIconNames } from "./iconSearch.ts";
import type { EnvironmentThreadShell } from "./state/models.ts";
import {
  buildThreadGroupEditChanges,
  canonicalThreadGroupForest,
  canReparentThreadGroup,
  threadGroupBreadcrumb,
  threadGroupEditTargets,
  threadGroupIcons,
  threadGroupName,
} from "./state/threadGroups.ts";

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

interface Draft {
  id: string;
  originalName: string;
  originalIcon: ThreadGroup["icon"];
  originalParentId: string | null;
  parentGroup: ThreadGroup | null;
  parents?: readonly ThreadGroupRef[] | undefined;
  name: string;
  mode: ProjectIconOverride["kind"];
  color: ProjectIconColor;
  iconName: string | undefined;
  emoji: string;
  letters: string;
}

export interface ThreadGroupParentOption {
  readonly id: string;
  readonly group: ThreadGroup;
  readonly breadcrumb: string;
}

/** Cycle-free candidate parent groups for `groupId`, sorted by breadcrumb. */
export function threadGroupParentOptions(
  groupId: string,
  threads: readonly EnvironmentThreadShell[],
): ReadonlyArray<ThreadGroupParentOption> {
  const forest = canonicalThreadGroupForest(threads.filter((thread) => thread.archivedAt === null));
  const options: ThreadGroupParentOption[] = [];
  for (const node of forest.values()) {
    if (!canReparentThreadGroup(forest, groupId, node.id)) continue;
    options.push({
      id: node.id,
      group: node.group,
      breadcrumb: threadGroupBreadcrumb(node.group),
    });
  }
  options.sort((a, b) => a.breadcrumb.localeCompare(b.breadcrumb));
  return options;
}

export function groupDraft(group: ThreadGroup, threads: readonly EnvironmentThreadShell[]): Draft {
  const { id, name } = group;
  const icon = group.icon ?? threadGroupIcons(threads).get(id);
  const forest = canonicalThreadGroupForest(threads.filter((thread) => thread.archivedAt === null));
  const canonicalNode = forest.get(id);
  const parents = canonicalNode ? canonicalNode.parents : group.parents;
  const parentId = parents && parents.length > 0 ? parents.at(-1)!.id : null;
  const parentGroup = parentId === null ? null : (forest.get(parentId)?.group ?? null);
  return {
    id,
    originalName: name,
    originalIcon: icon,
    originalParentId: parentId,
    parentGroup,
    ...(parents && parents.length > 0 ? { parents } : {}),
    name,
    mode: icon?.kind ?? "lucide",
    color: icon && icon.kind !== "emoji" ? icon.color : "blue",
    iconName: icon?.kind === "lucide" ? icon.name : undefined,
    emoji: icon?.kind === "emoji" ? icon.emoji : "",
    letters: icon?.kind === "monogram" ? icon.text : projectMonogram(name),
  };
}

export type ThreadGroupEditsResult =
  | {
      readonly ok: true;
      readonly changes: Array<{
        readonly thread: EnvironmentThreadShell;
        readonly group: ThreadGroup;
      }>;
    }
  | { readonly ok: false; readonly reason: "invalid-draft" | "invalid-parent" };

export function resolveThreadGroupEdits(
  draft: Draft,
  threads: readonly EnvironmentThreadShell[],
): ThreadGroupEditsResult {
  const next = editedThreadGroup(draft);
  if (!next) return { ok: false, reason: "invalid-draft" };
  const keepName = next.name === draft.originalName;
  const keepIcon = sameThreadGroup(next, { ...next, icon: draft.originalIcon });
  const nextParentId = draft.parentGroup?.id ?? null;
  if (nextParentId !== draft.originalParentId) {
    const liveForest = canonicalThreadGroupForest(
      threads.filter((thread) => thread.archivedAt === null),
    );
    if (draft.parentGroup !== null) {
      const resolvedParent = liveForest.get(draft.parentGroup.id)?.group;
      if (
        !resolvedParent ||
        threadGroupHasCycle(resolvedParent) ||
        threadGroupContainsId(resolvedParent, draft.id) ||
        !canReparentThreadGroup(liveForest, draft.id, resolvedParent.id)
      ) {
        return { ok: false, reason: "invalid-parent" };
      }
    }
    const liveNode = liveForest.get(draft.id);
    return {
      ok: true,
      changes: buildThreadGroupEditChanges(
        threads,
        draft.id,
        {
          name: keepName ? (liveNode?.name ?? next.name) : next.name,
          icon: keepIcon ? (liveNode ? liveNode.icon : next.icon) : next.icon,
          parentGroup: draft.parentGroup,
        },
        { includeArchived: true },
      ),
    };
  }
  const changes = threadGroupEditTargets(threads, draft.id).flatMap((thread) => {
    const live = thread.group!;
    if (live.id === draft.id) {
      const name = next.name === draft.originalName ? live.name : next.name;
      const icon = keepIcon ? live.icon : next.icon;
      const group = normalizeThreadGroup({
        id: live.id,
        name,
        ...(icon !== undefined ? { icon } : {}),
        ...(live.parents && live.parents.length > 0 ? { parents: live.parents } : {}),
      });
      return sameThreadGroup(live, group) ? [] : [{ thread, group }];
    }
    const liveParents = live.parents ?? [];
    const index = liveParents.findIndex((parent) => parent.id === draft.id);
    if (index < 0) return [];
    const liveRef = liveParents[index]!;
    const name = next.name === draft.originalName ? liveRef.name : next.name;
    const icon = keepIcon ? liveRef.icon : next.icon;
    const updatedRef = threadGroupRefOf({
      id: draft.id,
      name,
      ...(icon !== undefined ? { icon } : {}),
    });
    const group = normalizeThreadGroup({
      ...live,
      parents: liveParents.map((parent, i) => (i === index ? updatedRef : parent)),
    });
    return sameThreadGroup(live, group) ? [] : [{ thread, group }];
  });
  return { ok: true, changes };
}

export function threadGroupEdits(draft: Draft, threads: readonly EnvironmentThreadShell[]) {
  const result = resolveThreadGroupEdits(draft, threads);
  return result.ok ? result.changes : [];
}

export function editedThreadGroup(draft: Draft): ThreadGroup | null {
  const name = threadGroupName(draft.name);
  if (!name) return null;
  const { id, mode: kind, color, originalIcon, parentGroup, parents } = draft;
  const resolvedParents =
    parentGroup !== null
      ? threadGroupPath(parentGroup)
      : draft.originalParentId !== null
        ? []
        : parents;
  const withParents = (base: ThreadGroup) =>
    normalizeThreadGroup({
      ...base,
      ...(resolvedParents && resolvedParents.length > 0 ? { parents: resolvedParents } : {}),
    });
  if (kind === "lucide") {
    return withParents(
      draft.iconName ? { id, name, icon: { kind, name: draft.iconName, color } } : { id, name },
    );
  }
  if (kind === "emoji") {
    const emoji = draft.emoji.trim();
    if (originalIcon?.kind === kind && originalIcon.emoji === emoji)
      return withParents({ id, name, icon: originalIcon });
    return emoji.length <= 32 && emojiRegex().exec(emoji)?.[0] === emoji
      ? withParents({ id, name, icon: { kind, emoji } })
      : null;
  }
  if (originalIcon?.kind === kind && originalIcon.text === draft.letters)
    return withParents({ id, name, icon: { ...originalIcon, color } });
  const text = draft.letters.normalize("NFKC").trim().toUpperCase();
  return isMonogram(text) && countProjectMonogramGraphemes(text) <= 2
    ? withParents({ id, name, icon: { kind, text, color } })
    : null;
}
