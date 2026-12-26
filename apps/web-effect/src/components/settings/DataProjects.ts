import { MAX_SCRIPT_ID_LENGTH } from "@t3tools/contracts/keybindings";
import {
  ProjectIconColor,
  ProjectMonogramText,
  ProjectScriptIcon,
  type ProjectIconOverride,
  type ProjectScript,
} from "@t3tools/contracts/project";
import { countProjectMonogramGraphemes, projectMonogram } from "@t3tools/shared/projectMonogram";
import type * as Html from "effect/ui/html/Html";
import * as Schema from "effect/Schema";

import type { DataProject } from "../../services/SettingsDataApi.ts";
import { PROJECT_ICON_BADGE_CLASSES } from "../../ui/index.ts";
import { DEFAULT_LUCIDE_PROJECT_ICON, LucideIcon } from "./DataLucideIcons.ts";
import { mSource, msg } from "gt-i18n";
import type { Marked } from "@t3tools/client-runtime/errors";
import type { M as Messages } from "gt-i18n";

// Ports of apps/web's projectScripts.ts and projectIdentity.ts for the Projects section.

export const PROJECT_ICON_TEXT_CLASS: Record<ProjectIconColor, string> = PROJECT_ICON_BADGE_CLASSES;

export const PROJECT_ICON_COLORS = ProjectIconColor.literals;

const isProjectMonogramText = Schema.is(ProjectMonogramText);

export const PROJECT_ICON_COLOR_LABELS: Record<ProjectIconColor, Marked> = {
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
};

export function projectColor(projectName: string): ProjectIconColor {
  const seed = projectName.normalize("NFKC").trim().toLocaleLowerCase("en-US") || "project";
  let index = 0;
  for (const glyph of seed) {
    index = (index * 31 + (glyph.codePointAt(0) ?? 0)) % PROJECT_ICON_COLORS.length;
  }
  return PROJECT_ICON_COLORS[index] ?? "blue";
}

/** What the project's icon shows: its override, else the monogram apps/web derives. */
export function projectBadge(project: Pick<DataProject, "title" | "projectIcon">): {
  readonly text: string;
  readonly color: ProjectIconColor;
} {
  const icon = project.projectIcon;
  if (icon?.kind === "monogram") return { text: icon.text, color: icon.color };
  if (icon?.kind === "emoji") return { text: icon.emoji, color: "gray" };
  if (icon?.kind === "lucide") return { text: projectMonogram(project.title), color: icon.color };
  return { text: projectMonogram(project.title), color: projectColor(project.title) };
}

/** The project's icon tile: a Lucide icon, emoji or monogram in the project colour. */
export const ProjectBadge = <M>(
  h: Html.H<M>,
  project: Pick<DataProject, "title" | "projectIcon">,
  size: "sm" | "default" = "default",
) => {
  const { text, color } = projectBadge(project);
  const icon = project.projectIcon;
  const glyph = icon?.kind === "lucide" ? LucideIcon(h, icon.name, size === "sm" ? 12 : 14) : null;
  return h.span
    .attr("aria-hidden", "true")
    .class(
      "inline-flex shrink-0 items-center justify-center rounded-md font-semibold",
      size === "sm" ? "size-5 text-[10px]" : "size-6 text-[11px]",
      PROJECT_ICON_TEXT_CLASS[color],
    )
    .children(glyph ?? text.slice(0, 2));
};

/** apps/web's "Project icon" row description: the override, else the icon file or "Automatic". */
export function projectIconDescription(
  project: Pick<DataProject, "projectIcon" | "faviconPath">,
  resolve: Messages = mSource,
): string {
  const icon = project.projectIcon;
  if (icon?.kind === "lucide") return `${icon.name} · ${icon.color}`;
  if (icon?.kind === "monogram") return `${icon.text} · ${icon.color}`;
  if (icon?.kind === "emoji") return icon.emoji;
  return project.faviconPath ?? resolve(msg("Automatic"));
}

/** apps/web's projectIconOptions.ts emoji set for the icon picker. */
export const PROJECT_EMOJIS: ReadonlyArray<{ readonly emoji: string; readonly label: Marked }> = [
  { emoji: "💻", label: msg({ context: "emoji name, project icon" })`Computer` },
  { emoji: "🛠️", label: msg({ context: "emoji name, project icon" })`Tools` },
  { emoji: "🚀", label: msg({ context: "emoji name, project icon" })`Rocket` },
  { emoji: "🤖", label: msg({ context: "emoji name, project icon" })`Robot` },
  { emoji: "✨", label: msg({ context: "emoji name, project icon" })`Sparkles` },
  { emoji: "⚡", label: msg({ context: "emoji name, project icon" })`Lightning` },
  { emoji: "🌐", label: msg({ context: "emoji name, project icon" })`Web` },
  { emoji: "📱", label: msg({ context: "emoji name, project icon" })`Mobile` },
  { emoji: "🖥️", label: msg({ context: "emoji name, project icon" })`Desktop` },
  { emoji: "⌨️", label: msg({ context: "emoji name, project icon" })`Keyboard` },
  { emoji: "⚙️", label: msg({ context: "emoji name, project icon" })`Gear` },
  { emoji: "🗄️", label: msg({ context: "emoji name, project icon" })`Database` },
  { emoji: "☁️", label: msg({ context: "emoji name, project icon" })`Cloud` },
  { emoji: "📦", label: msg({ context: "emoji name, project icon" })`Package` },
  { emoji: "📚", label: msg({ context: "emoji name, project icon" })`Books` },
  { emoji: "🧪", label: msg({ context: "emoji name, project icon" })`Test tube` },
  { emoji: "🔒", label: msg({ context: "emoji name, project icon" })`Lock` },
  { emoji: "🎮", label: msg({ context: "emoji name, project icon" })`Game` },
  { emoji: "🎵", label: msg({ context: "emoji name, project icon" })`Music` },
  { emoji: "🎬", label: msg({ context: "emoji name, project icon" })`Movie` },
  { emoji: "🖼️", label: msg({ context: "emoji name, project icon" })`Picture` },
  { emoji: "🛍️", label: msg({ context: "emoji name, project icon" })`Shopping` },
  { emoji: "🔥", label: msg({ context: "emoji name, project icon" })`Fire` },
  { emoji: "💡", label: msg({ context: "emoji name, project icon" })`Idea` },
  { emoji: "🧩", label: msg({ context: "emoji name, project icon" })`Puzzle` },
  { emoji: "📊", label: msg({ context: "emoji name, project icon" })`Chart` },
  { emoji: "🧠", label: msg({ context: "emoji name, project icon" })`Brain` },
  { emoji: "🦄", label: msg({ context: "emoji name, project icon" })`Unicorn` },
  { emoji: "🐙", label: msg({ context: "emoji name, project icon" })`Octopus` },
  { emoji: "🌱", label: msg({ context: "emoji name, project icon" })`Seedling` },
];

/** The first emoji of a pasted value, as apps/web's `firstEmoji`. */
export function firstEmoji(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const segments = new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(trimmed);
  const segment = segments[Symbol.iterator]().next().value?.segment;
  const isFlag = /^\p{Regional_Indicator}{2}$/u.test(segment ?? "");
  const isKeycap = /^[#*0-9]\uFE0F?\u20E3$/u.test(segment ?? "");
  if (!segment || (!/\p{Extended_Pictographic}/u.test(segment) && !isFlag && !isKeycap)) {
    return null;
  }
  return segment;
}

/** One or two letters or digits, as apps/web's `isValidProjectMonogram`. */
export function isValidProjectMonogram(text: string): boolean {
  if (!isProjectMonogramText(text)) return false;
  const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
  return countProjectMonogramGraphemes(text, segmenter) <= 2;
}

export const IconDraft = Schema.Struct({
  kind: Schema.Literals(["lucide", "emoji", "monogram"]),
  name: Schema.String,
  query: Schema.String,
  letters: Schema.String,
  emoji: Schema.String,
  /** The grid's pick, which emptying the custom emoji box falls back to. */
  pickedEmoji: Schema.String,
  customEmoji: Schema.String,
  color: ProjectIconColor,
});
export type IconDraft = typeof IconDraft.Type;

/** The picker's starting draft, as apps/web's ProjectIconPickerBody state. */
export function iconDraftFor(title: string, current: ProjectIconOverride | null): IconDraft {
  const emoji = current?.kind === "emoji" ? current.emoji : "💻";
  return {
    kind: current?.kind ?? "lucide",
    name: current?.kind === "lucide" ? current.name : DEFAULT_LUCIDE_PROJECT_ICON,
    query: "",
    letters: current?.kind === "monogram" ? current.text : projectMonogram(title),
    emoji,
    pickedEmoji: PROJECT_EMOJIS.some((option) => option.emoji === emoji) ? emoji : "",
    // A saved emoji outside the presets shows in the field it was pasted into.
    customEmoji:
      current?.kind === "emoji" && !PROJECT_EMOJIS.some((option) => option.emoji === current.emoji)
        ? current.emoji
        : "",
    color: current && current.kind !== "emoji" ? current.color : projectColor(title),
  };
}

export const draftMonogram = (draft: IconDraft) =>
  draft.letters.normalize("NFKC").trim().toUpperCase();

/** A pasted value that holds no emoji. */
export const invalidCustomEmoji = (draft: IconDraft) =>
  draft.customEmoji.trim() !== "" && firstEmoji(draft.customEmoji) === null;

/**
 * The override a draft saves, or null for a monogram that isn't one or two letters, or an emoji
 * draft whose pasted value holds no emoji.
 */
export function iconFromDraft(draft: IconDraft): ProjectIconOverride | null {
  if (draft.kind === "lucide") return { kind: "lucide", name: draft.name, color: draft.color };
  if (draft.kind === "emoji") {
    const chosen =
      draft.customEmoji.trim() !== ""
        ? !invalidCustomEmoji(draft)
        : PROJECT_EMOJIS.some((option) => option.emoji === draft.emoji);
    return chosen ? { kind: "emoji", emoji: draft.emoji } : null;
  }
  const text = draftMonogram(draft);
  return isValidProjectMonogram(text) ? { kind: "monogram", text, color: draft.color } : null;
}

export const ScriptDraft = Schema.Struct({
  editingId: Schema.NullOr(Schema.String),
  name: Schema.String,
  command: Schema.String,
  icon: ProjectScriptIcon,
  runOnWorktreeCreate: Schema.Boolean,
  waitForSetup: Schema.Boolean,
  runOnSettle: Schema.Boolean,
  stopOnSettle: Schema.Boolean,
  previewUrl: Schema.String,
  autoOpenPreview: Schema.Boolean,
  shortcut: Schema.String,
});
export type ScriptDraft = typeof ScriptDraft.Type;

export const EMPTY_SCRIPT_DRAFT: ScriptDraft = {
  editingId: null,
  name: "",
  command: "",
  icon: "play",
  runOnWorktreeCreate: false,
  waitForSetup: false,
  runOnSettle: false,
  stopOnSettle: false,
  previewUrl: "",
  autoOpenPreview: false,
  shortcut: "",
};

export function scriptDraftFor(script: ProjectScript, shortcut = ""): ScriptDraft {
  return {
    previewUrl: script.previewUrl ?? "",
    autoOpenPreview: script.autoOpenPreview === true,
    shortcut,
    editingId: script.id,
    name: script.name,
    command: script.command,
    icon: script.icon,
    runOnWorktreeCreate: script.runOnWorktreeCreate,
    waitForSetup: script.runOnWorktreeCreate && script.async === false,
    runOnSettle: script.runOnSettle === true,
    stopOnSettle: script.stopOnSettle === true,
  };
}

function normalizeScriptId(value: string): string {
  const cleaned = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (cleaned.length === 0) return "script";
  if (cleaned.length <= MAX_SCRIPT_ID_LENGTH) return cleaned;
  return cleaned.slice(0, MAX_SCRIPT_ID_LENGTH).replace(/-+$/g, "") || "script";
}

export function nextProjectScriptId(name: string, existingIds: Iterable<string>): string {
  const taken = new Set(existingIds);
  const baseId = normalizeScriptId(name);
  if (!taken.has(baseId)) return baseId;
  for (let suffix = 2; suffix < 10_000; suffix += 1) {
    const candidate = `${baseId}-${suffix}`;
    const safe =
      candidate.length <= MAX_SCRIPT_ID_LENGTH
        ? candidate
        : `${baseId.slice(0, Math.max(1, MAX_SCRIPT_ID_LENGTH - String(suffix).length - 1))}-${suffix}`;
    if (!taken.has(safe)) return safe;
  }
  return `${baseId}-x`.slice(0, MAX_SCRIPT_ID_LENGTH);
}

/** The scripts after saving a draft, or null while the draft is incomplete. */
export function saveScriptDraft(
  scripts: ReadonlyArray<ProjectScript>,
  draft: ScriptDraft,
): { readonly scripts: ReadonlyArray<ProjectScript>; readonly id: string } | null {
  const name = draft.name.trim();
  const command = draft.command.trim();
  if (!name || !command) return null;
  const existing = draft.editingId
    ? scripts.find((script) => script.id === draft.editingId)
    : undefined;
  const id =
    existing?.id ??
    nextProjectScriptId(
      name,
      scripts.map((script) => script.id),
    );
  const previewUrl = draft.previewUrl.trim();
  // apps/web's buildProjectScript: the script is rebuilt from the form, not merged.
  const next: ProjectScript = {
    id,
    name,
    command,
    icon: draft.icon,
    runOnWorktreeCreate: draft.runOnWorktreeCreate,
    ...(draft.runOnWorktreeCreate && draft.waitForSetup ? { async: false } : {}),
    ...(draft.runOnSettle ? { runOnSettle: true } : {}),
    ...(draft.stopOnSettle ? { stopOnSettle: true } : {}),
    ...(previewUrl ? { previewUrl, autoOpenPreview: draft.autoOpenPreview } : {}),
  };
  // A worktree setup or settle action is one per project, as in apps/web.
  const released = scripts.map((script) =>
    script.id === id
      ? script
      : {
          ...script,
          ...(next.runOnWorktreeCreate && script.runOnWorktreeCreate
            ? { runOnWorktreeCreate: false }
            : {}),
          ...(next.runOnSettle && script.runOnSettle ? { runOnSettle: false } : {}),
        },
  );
  return {
    id,
    scripts: existing
      ? released.map((script) => (script.id === id ? next : script))
      : [...released, next],
  };
}

export { SCRIPT_ICON_LABELS, ScriptIcon } from "../scriptIcon.ts";
