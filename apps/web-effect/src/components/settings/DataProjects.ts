import {
  MAX_SCRIPT_ID_LENGTH,
  ProjectIconColor,
  ProjectScriptIcon,
  type ProjectIconOverride,
  type ProjectScript,
} from "@t3tools/contracts";
import { projectMonogram } from "@t3tools/shared/projectMonogram";
import type { Html } from "@effect/ui/html";
import * as Schema from "effect/Schema";

import { Bug, FlaskConical, Hammer, ListChecks, Play, Wrench } from "lucide";

import type { DataProject } from "../../services/SettingsDataApi.ts";
import {
  LucideIcon as LucideSvg,
  PROJECT_ICON_BADGE_CLASSES,
  type LucideIconNode,
} from "../../ui/index.ts";
import { DEFAULT_LUCIDE_PROJECT_ICON, LucideIcon } from "./DataLucideIcons.ts";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

// Ports of apps/web's projectScripts.ts and projectIdentity.ts for the Projects section.

export const PROJECT_ICON_TEXT_CLASS: Record<ProjectIconColor, string> = PROJECT_ICON_BADGE_CLASSES;

export const PROJECT_ICON_COLORS = ProjectIconColor.literals;

export const PROJECT_ICON_COLOR_LABELS: Record<ProjectIconColor, string> = {
  gray: msg("Gray", { $context: "colour name, project icon colour" }),
  red: msg("Red", { $context: "colour name, project icon colour" }),
  orange: msg("Orange", { $context: "colour name, project icon colour" }),
  amber: msg("Amber", { $context: "colour name, project icon colour" }),
  yellow: msg("Yellow", { $context: "colour name, project icon colour" }),
  lime: msg("Lime", { $context: "colour name, project icon colour" }),
  green: msg("Green", { $context: "colour name, project icon colour" }),
  emerald: msg("Emerald", { $context: "colour name, project icon colour" }),
  teal: msg("Teal", { $context: "colour name, project icon colour" }),
  cyan: msg("Cyan", { $context: "colour name, project icon colour" }),
  sky: msg("Sky", { $context: "colour name, project icon colour" }),
  blue: msg("Blue", { $context: "colour name, project icon colour" }),
  indigo: msg("Indigo", { $context: "colour name, project icon colour" }),
  violet: msg("Violet", { $context: "colour name, project icon colour" }),
  purple: msg("Purple", { $context: "colour name, project icon colour" }),
  fuchsia: msg("Fuchsia", { $context: "colour name, project icon colour" }),
  pink: msg("Pink", { $context: "colour name, project icon colour" }),
  rose: msg("Rose", { $context: "colour name, project icon colour" }),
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
  resolve: MFunctionType = mFallback,
): string {
  const icon = project.projectIcon;
  if (icon?.kind === "lucide") return `${icon.name} · ${icon.color}`;
  if (icon?.kind === "monogram") return `${icon.text} · ${icon.color}`;
  if (icon?.kind === "emoji") return icon.emoji;
  return project.faviconPath ?? resolve(msg("Automatic"));
}

/** apps/web's projectIconOptions.ts emoji set for the icon picker. */
export const PROJECT_EMOJIS: ReadonlyArray<{ readonly emoji: string; readonly label: string }> = [
  { emoji: "💻", label: msg("Computer", { $context: "emoji name, project icon" }) },
  { emoji: "🛠️", label: msg("Tools", { $context: "emoji name, project icon" }) },
  { emoji: "🚀", label: msg("Rocket", { $context: "emoji name, project icon" }) },
  { emoji: "🤖", label: msg("Robot", { $context: "emoji name, project icon" }) },
  { emoji: "✨", label: msg("Sparkles", { $context: "emoji name, project icon" }) },
  { emoji: "⚡", label: msg("Lightning", { $context: "emoji name, project icon" }) },
  { emoji: "🌐", label: msg("Web", { $context: "emoji name, project icon" }) },
  { emoji: "📱", label: msg("Mobile", { $context: "emoji name, project icon" }) },
  { emoji: "🖥️", label: msg("Desktop", { $context: "emoji name, project icon" }) },
  { emoji: "⌨️", label: msg("Keyboard", { $context: "emoji name, project icon" }) },
  { emoji: "⚙️", label: msg("Gear", { $context: "emoji name, project icon" }) },
  { emoji: "🗄️", label: msg("Database", { $context: "emoji name, project icon" }) },
  { emoji: "☁️", label: msg("Cloud", { $context: "emoji name, project icon" }) },
  { emoji: "📦", label: msg("Package", { $context: "emoji name, project icon" }) },
  { emoji: "📚", label: msg("Books", { $context: "emoji name, project icon" }) },
  { emoji: "🧪", label: msg("Test tube", { $context: "emoji name, project icon" }) },
  { emoji: "🔒", label: msg("Lock", { $context: "emoji name, project icon" }) },
  { emoji: "🎮", label: msg("Game", { $context: "emoji name, project icon" }) },
  { emoji: "🎵", label: msg("Music", { $context: "emoji name, project icon" }) },
  { emoji: "🎬", label: msg("Movie", { $context: "emoji name, project icon" }) },
  { emoji: "🖼️", label: msg("Picture", { $context: "emoji name, project icon" }) },
  { emoji: "🛍️", label: msg("Shopping", { $context: "emoji name, project icon" }) },
  { emoji: "🔥", label: msg("Fire", { $context: "emoji name, project icon" }) },
  { emoji: "💡", label: msg("Idea", { $context: "emoji name, project icon" }) },
  { emoji: "🧩", label: msg("Puzzle", { $context: "emoji name, project icon" }) },
  { emoji: "📊", label: msg("Chart", { $context: "emoji name, project icon" }) },
  { emoji: "🧠", label: msg("Brain", { $context: "emoji name, project icon" }) },
  { emoji: "🦄", label: msg("Unicorn", { $context: "emoji name, project icon" }) },
  { emoji: "🐙", label: msg("Octopus", { $context: "emoji name, project icon" }) },
  { emoji: "🌱", label: msg("Seedling", { $context: "emoji name, project icon" }) },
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
  if (!/^[\p{L}\p{N}][\p{L}\p{N}\p{M}\u200C\u200D]*$/u.test(text) || text.length > 32) return false;
  return (
    Array.from(new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text)).length <= 2
  );
}

export const IconDraft = Schema.Struct({
  kind: Schema.Literals(["lucide", "emoji", "monogram"]),
  name: Schema.String,
  query: Schema.String,
  letters: Schema.String,
  emoji: Schema.String,
  customEmoji: Schema.String,
  color: ProjectIconColor,
});
export type IconDraft = typeof IconDraft.Type;

/** The picker's starting draft, as apps/web's ProjectIconPickerBody state. */
export function iconDraftFor(title: string, current: ProjectIconOverride | null): IconDraft {
  return {
    kind: current?.kind ?? "lucide",
    name: current?.kind === "lucide" ? current.name : DEFAULT_LUCIDE_PROJECT_ICON,
    query: "",
    letters: current?.kind === "monogram" ? current.text : projectMonogram(title),
    emoji: current?.kind === "emoji" ? current.emoji : "💻",
    customEmoji: "",
    color: current && current.kind !== "emoji" ? current.color : projectColor(title),
  };
}

export const draftMonogram = (draft: IconDraft) =>
  draft.letters.normalize("NFKC").trim().toUpperCase();

/** The override a draft saves, or null for a monogram that isn't one or two letters. */
export function iconFromDraft(draft: IconDraft): ProjectIconOverride | null {
  if (draft.kind === "lucide") return { kind: "lucide", name: draft.name, color: draft.color };
  if (draft.kind === "emoji") return { kind: "emoji", emoji: draft.emoji };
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

export const SCRIPT_ICON_LABELS: Record<ProjectScriptIcon, string> = {
  play: msg("Play"),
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
