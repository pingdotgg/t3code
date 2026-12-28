import { searchIconNames } from "@t3tools/client-runtime/icon-search";
import { ProjectMonogramText } from "@t3tools/contracts/project";
import { countProjectMonogramGraphemes } from "@t3tools/shared/projectMonogram";
import * as Schema from "effect/Schema";
import { msg, type Msg } from "gt-react";
import { lucideIconByName, lucideIconNames } from "./lib/lucideIconByName";

const isProjectMonogramText = Schema.is(ProjectMonogramText);

const categories: ReadonlyArray<{
  readonly label: string | Msg;
  readonly icons: ReadonlyArray<string>;
  readonly families: RegExp;
}> = [
  {
    label: msg({ context: "icon picker section" })`Work`,
    families:
      /^(briefcase|kanban|calendar|chart|clipboard|list|mail|message|inbox|user|contact|presentation|notebook|megaphone|table|wallet|building|banknote|badge|handshake)(?:-|$)/,
    icons: [
      "briefcase",
      "kanban",
      "list-todo",
      "clipboard-list",
      "calendar",
      "target",
      "flag",
      "trophy",
      "presentation",
      "chart-line",
      "chart-pie",
      "users",
      "message-square",
      "mail",
      "inbox",
      "megaphone",
      "handshake",
    ],
  },
  {
    label: msg({ context: "icon picker section" })`Code`,
    families:
      /^(code|terminal|braces|brackets|binary|bug|git|cloud-download|cloud-upload|database|hard-drive|server|cpu|bot|circuit|network|pc-case|laptop|monitor|smartphone|mouse|usb|workflow|webhook|wifi|router|component|blocks|panels|square-code|square-terminal|plug|cable|memory|square-function|keyboard)(?:-|$)/,
    icons: [
      "folder-code",
      "code-xml",
      "terminal",
      "braces",
      "bug",
      "git-branch",
      "git-pull-request",
      "git-merge",
      "git-commit-horizontal",
      "server",
      "database",
      "cpu",
      "bot",
      "sparkles",
      "workflow",
      "blocks",
      "puzzle",
      "cloud-cog",
    ],
  },
  {
    label: msg({ context: "icon picker section" })`Files`,
    families:
      /^(folder|file|archive|book|bookmark|notebook|paperclip|package|image|library|sheet|newspaper)(?:-|$)/,
    icons: [
      "folder",
      "folder-open",
      "folder-git-2",
      "file",
      "file-text",
      "file-code",
      "files",
      "archive",
      "book-open",
      "notebook-pen",
      "bookmark",
      "image",
      "paperclip",
      "package",
    ],
  },
  {
    label: msg({ context: "icon picker section" })`Status`,
    families:
      /^(circle-check|check|circle-x|x|circle-alert|triangle-alert|info|badge|bell|timer|hourglass|alarm|clock|shield|lock|key|heart|flag|star|pin|zap|eye|loader|battery|signal|progress|thumbs)(?:-|$)/,
    icons: [
      "circle-check",
      "circle-alert",
      "circle-dot",
      "clock",
      "hourglass",
      "timer",
      "eye",
      "shield-check",
      "lock",
      "flame",
      "zap",
      "star",
      "heart",
      "pin",
      "bell",
    ],
  },
  {
    label: msg({ context: "icon picker section" })`Objects`,
    families:
      /^(wrench|hammer|cog|flask|beaker|test-tube|key|palette|pen|paint|brush|pencil|eraser|camera|video|music|guitar|gamepad|dices|gift|shopping|brain|lightbulb|wine|coffee|cup|glass|utensils|pizza|cake|apple|bike|car|plane|rocket|box|scissors|tool|drill|sword|gem|crown|lamp)(?:-|$)/,
    icons: [
      "rocket",
      "wrench",
      "cog",
      "lightbulb",
      "flask-conical",
      "key",
      "palette",
      "pen-tool",
      "camera",
      "music",
      "gamepad-2",
      "gift",
      "coffee",
      "shopping-bag",
      "brain",
    ],
  },
  {
    label: msg({ context: "icon picker section" })`Places`,
    families:
      /^(globe|earth|house|map|compass|plane|leaf|sun|moon|tree|flower|mountain|waves|wind|snowflake|cloud|rainbow|sprout|palmtree|landmark|school|church|hospital|castle|factory|building|store|university|tent|hotel|home|navigation|route|train|ship|tower|bridge|warehouse|footprints|signpost)(?:-|$)/,
    icons: [
      "earth",
      "cloud",
      "smartphone",
      "monitor",
      "layers",
      "house",
      "map",
      "compass",
      "plane",
      "leaf",
      "sun",
      "moon",
    ],
  },
];

export const PROJECT_ICON_CATEGORIES = categories.map(({ label, icons, families }) => ({
  label,
  icons: [...new Set([...icons, ...lucideIconNames.filter((name) => families.test(name))])],
}));

const CATEGORY_ICONS = categories.flatMap((category) => category.icons);
const ALL_ICONS = [...new Set([...CATEGORY_ICONS, ...lucideIconNames])].filter((name) =>
  lucideIconByName(name),
);

export const PROJECT_EMOJI_CATEGORIES: ReadonlyArray<{
  readonly label: string | Msg;
  readonly emojis: ReadonlyArray<{ readonly emoji: string; readonly label: string | Msg }>;
}> = [
  {
    label: msg({ context: "emoji picker section" })`Work and tech`,
    emojis: [
      { emoji: "💻", label: msg({ context: "emoji name, project icon" })`Computer` },
      { emoji: "🖥️", label: msg({ context: "emoji name, project icon" })`Desktop` },
      { emoji: "⌨️", label: msg({ context: "emoji name, project icon" })`Keyboard` },
      { emoji: "📱", label: msg({ context: "emoji name, project icon" })`Mobile` },
      { emoji: "🌐", label: msg({ context: "emoji name, project icon" })`Web` },
      { emoji: "🤖", label: msg({ context: "emoji name, project icon" })`Robot` },
      { emoji: "🧠", label: msg({ context: "emoji name, project icon" })`Brain` },
      { emoji: "⚙️", label: msg({ context: "emoji name, project icon" })`Gear` },
      { emoji: "🛠️", label: msg({ context: "emoji name, project icon" })`Tools` },
      { emoji: "🧪", label: msg({ context: "emoji name, project icon" })`Test tube` },
      { emoji: "🗄️", label: msg({ context: "emoji name, project icon" })`Database` },
      { emoji: "☁️", label: msg({ context: "emoji name, project icon" })`Cloud` },
      { emoji: "📦", label: msg({ context: "emoji name, project icon" })`Package` },
      { emoji: "🔒", label: msg({ context: "emoji name, project icon" })`Lock` },
    ],
  },
  {
    label: msg({ context: "emoji picker section" })`Ideas and status`,
    emojis: [
      { emoji: "🚀", label: msg({ context: "emoji name, project icon" })`Rocket` },
      { emoji: "✨", label: msg({ context: "emoji name, project icon" })`Sparkles` },
      { emoji: "⚡", label: msg({ context: "emoji name, project icon" })`Lightning` },
      { emoji: "🔥", label: msg({ context: "emoji name, project icon" })`Fire` },
      { emoji: "💡", label: msg({ context: "emoji name, project icon" })`Idea` },
      { emoji: "🧩", label: msg({ context: "emoji name, project icon" })`Puzzle` },
      { emoji: "📊", label: msg({ context: "emoji name, project icon" })`Chart` },
      { emoji: "📚", label: msg({ context: "emoji name, project icon" })`Books` },
    ],
  },
  {
    label: msg({ context: "emoji picker section" })`Fun and life`,
    emojis: [
      { emoji: "🎮", label: msg({ context: "emoji name, project icon" })`Game` },
      { emoji: "🎵", label: msg({ context: "emoji name, project icon" })`Music` },
      { emoji: "🎬", label: msg({ context: "emoji name, project icon" })`Movie` },
      { emoji: "🖼️", label: msg({ context: "emoji name, project icon" })`Picture` },
      { emoji: "🛍️", label: msg({ context: "emoji name, project icon" })`Shopping` },
      { emoji: "🦄", label: msg({ context: "emoji name, project icon" })`Unicorn` },
      { emoji: "🐙", label: msg({ context: "emoji name, project icon" })`Octopus` },
      { emoji: "🌱", label: msg({ context: "emoji name, project icon" })`Seedling` },
    ],
  },
];

export const PROJECT_EMOJIS = PROJECT_EMOJI_CATEGORIES.flatMap((category) => category.emojis);

export function filterProjectIconNames(query: string): ReadonlyArray<string> {
  return searchIconNames(lucideIconNames, query, lucideIconNames.length) ?? ALL_ICONS;
}

// The server also rejects monograms longer than two graphemes (ProjectCommands.ts).
export function isValidProjectMonogram(text: string): boolean {
  if (!isProjectMonogramText(text)) return false;
  const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
  return countProjectMonogramGraphemes(text, segmenter) <= 2;
}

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
