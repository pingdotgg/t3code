import { sameThreadGroup, type ThreadGroup } from "@t3tools/contracts/orchestrationV2";
import {
  ProjectMonogramText,
  type ProjectIconColor,
  type ProjectIconOverride,
} from "@t3tools/contracts/project";
import { countProjectMonogramGraphemes, projectMonogram } from "@t3tools/shared/projectMonogram";
import * as Schema from "effect/Schema";
import emojiRegex from "emoji-regex";
import type { EnvironmentThreadShell } from "./state/models.ts";
import { threadGroupEditTargets, threadGroupIcons, threadGroupName } from "./state/threadGroups.ts";

const isMonogram = Schema.is(ProjectMonogramText);

interface Draft {
  id: string;
  originalName: string;
  originalIcon: ThreadGroup["icon"];
  name: string;
  mode: ProjectIconOverride["kind"];
  color: ProjectIconColor;
  iconName: string | undefined;
  emoji: string;
  letters: string;
}

export function groupDraft(group: ThreadGroup, threads: readonly EnvironmentThreadShell[]): Draft {
  const { id, name } = group;
  const icon = group.icon ?? threadGroupIcons(threads).get(id);
  return {
    id,
    originalName: name,
    originalIcon: icon,
    name,
    mode: icon?.kind ?? "lucide",
    color: icon && icon.kind !== "emoji" ? icon.color : "blue",
    iconName: icon?.kind === "lucide" ? icon.name : undefined,
    emoji: icon?.kind === "emoji" ? icon.emoji : "",
    letters: icon?.kind === "monogram" ? icon.text : projectMonogram(name),
  };
}

export function threadGroupEdits(draft: Draft, threads: readonly EnvironmentThreadShell[]) {
  const next = editedThreadGroup(draft);
  if (!next) return [];
  const keepIcon = sameThreadGroup(next, { ...next, icon: draft.originalIcon });
  return threadGroupEditTargets(threads, draft.id).flatMap((thread) => {
    const live = thread.group!;
    const name = next.name === draft.originalName ? live.name : next.name;
    const group = { ...(keepIcon ? live : next), name };
    return sameThreadGroup(live, group) ? [] : [{ thread, group }];
  });
}

export function editedThreadGroup(draft: Draft): ThreadGroup | null {
  const name = threadGroupName(draft.name);
  if (!name) return null;
  const { id, mode: kind, color, originalIcon } = draft;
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
