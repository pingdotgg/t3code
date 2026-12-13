import { useGT } from "gt-react";
import {
  BotIcon,
  BrainIcon,
  ChartNoAxesColumnIcon,
  CircleDashedIcon,
  CompassIcon,
  FilesIcon,
  FolderIcon,
  ListIcon,
  SettingsIcon,
  SquarePenIcon,
  type LucideIcon,
} from "lucide-react";

import { PullRequestGlyph } from "../components/pullRequest/pullRequestIcons";

import type { CapyPage } from "./windowTabsStore";

export interface CapyPageInfo {
  readonly page: CapyPage;
  readonly icon: LucideIcon;
  readonly href: string;
}

export const CAPY_PAGE_INFO: Record<CapyPage, CapyPageInfo> = {
  threads: { page: "threads", icon: ListIcon, href: "/threads" },
  issues: { page: "issues", icon: CircleDashedIcon, href: "/issues" },
  "pull-requests": {
    page: "pull-requests",
    icon: PullRequestGlyph.pullRequest,
    href: "/pull-requests",
  },
  automations: { page: "automations", icon: BotIcon, href: "/automations" },
  explore: { page: "explore", icon: CompassIcon, href: "/explore" },
  drive: { page: "drive", icon: FilesIcon, href: "/drive" },
  memory: { page: "memory", icon: BrainIcon, href: "/memory" },
  settings: { page: "settings", icon: SettingsIcon, href: "/settings" },
  usage: { page: "usage", icon: ChartNoAxesColumnIcon, href: "/usage" },
  projects: { page: "projects", icon: FolderIcon, href: "/" },
  other: { page: "other", icon: SquarePenIcon, href: "/" },
};

/** The footer navigation row, in Capy's order. */
export const CAPY_FOOTER_PAGES: ReadonlyArray<CapyPage> = [
  "threads",
  "issues",
  "pull-requests",
  "automations",
  "explore",
  "drive",
];

/** Translated page labels. gt only translates literal templates, so each label is spelled out. */
export function useCapyPageLabel(): (page: CapyPage) => string {
  const gt = useGT();
  return (page) => {
    switch (page) {
      case "threads":
        return gt`Threads`;
      case "issues":
        return gt({ context: "sidebar link to the list of issues" })`Issues`;
      case "pull-requests":
        return gt`Pull requests`;
      case "automations":
        return gt`Automations`;
      case "explore":
        return gt`Explore`;
      case "drive":
        return gt`Drive`;
      case "memory":
        return gt`Memory`;
      case "settings":
        return gt`Settings`;
      case "usage":
        return gt`Usage`;
      case "projects":
        return gt`Projects`;
      case "other":
        return gt`T3 Code`;
    }
  };
}
