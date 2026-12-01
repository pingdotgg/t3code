import {
  Archive,
  Book,
  BookOpen,
  Bot,
  Box,
  Clock,
  Cloud,
  CloudCog,
  Code,
  Code2,
  Cpu,
  Database,
  FileCode,
  FlaskConical,
  Folder,
  FolderCode,
  Gamepad2,
  GitBranch,
  GitPullRequest,
  Globe,
  Globe2,
  Heart,
  Image,
  Keyboard,
  Laptop,
  Layers,
  Layers3,
  MessageSquareDashed,
  Monitor,
  Music,
  Package,
  Palette,
  Rocket,
  Server,
  Settings,
  Shield,
  ShieldCheck,
  ShoppingBag,
  Smartphone,
  Sparkles,
  Terminal,
  Workflow,
  Wrench,
  Zap,
} from "lucide";

import type { LucideIconNode } from "./Lucide.ts";

// The Lucide icons the project-icon picker offers: apps/web's popular list first, then the
// earlier web-effect set. Only these are bundled; a saved name outside the set (picked in
// apps/web's full search) draws `folder-code`, apps/web's own fallback.
const ICONS: ReadonlyArray<readonly [string, LucideIconNode]> = [
  ["folder-code", FolderCode],
  ["code-2", Code2],
  ["terminal", Terminal],
  ["globe-2", Globe2],
  ["server", Server],
  ["database", Database],
  ["bot", Bot],
  ["sparkles", Sparkles],
  ["smartphone", Smartphone],
  ["monitor", Monitor],
  ["cloud-cog", CloudCog],
  ["package", Package],
  ["book-open", BookOpen],
  ["flask-conical", FlaskConical],
  ["shield-check", ShieldCheck],
  ["rocket", Rocket],
  ["gamepad-2", Gamepad2],
  ["music", Music],
  ["image", Image],
  ["shopping-bag", ShoppingBag],
  ["git-branch", GitBranch],
  ["workflow", Workflow],
  ["wrench", Wrench],
  ["layers-3", Layers3],
  ["folder", Folder],
  ["box", Box],
  ["cpu", Cpu],
  ["layers", Layers],
  ["git-pull-request", GitPullRequest],
  ["laptop", Laptop],
  ["file-code", FileCode],
  ["palette", Palette],
  ["keyboard", Keyboard],
  ["archive", Archive],
  ["clock", Clock],
  ["settings", Settings],
  ["code", Code],
  ["globe", Globe],
  ["book", Book],
  ["cloud", Cloud],
  ["zap", Zap],
  ["heart", Heart],
  ["shield", Shield],
];

// Scratch ("No project") projects default to this icon; it resolves but is not offered.
const BY_NAME = new Map([...ICONS, ["message-square-dashed", MessageSquareDashed] as const]);

export const PROJECT_LUCIDE_ICON_NAMES: ReadonlyArray<string> = ICONS.map(([name]) => name);
export const DEFAULT_PROJECT_LUCIDE_ICON = "folder-code";

/** The icon node for a saved Lucide name, or undefined when the picker's set doesn't hold it. */
export const projectLucideIcon = (name: string): LucideIconNode | undefined => BY_NAME.get(name);

/** The picker's names matching a search, in picker order. */
export const filterProjectLucideIcons = (query: string): ReadonlyArray<string> => {
  const needle = query.trim().toLowerCase();
  return needle === ""
    ? PROJECT_LUCIDE_ICON_NAMES
    : PROJECT_LUCIDE_ICON_NAMES.filter((name) => name.includes(needle));
};
