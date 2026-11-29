import {
  GitBranchIcon,
  HistoryIcon,
  LayersIcon,
  PlugIcon,
  RouteIcon,
  type LucideIcon,
} from "lucide-react";

import { PullRequestGlyph } from "../../pullRequest/pullRequestIcons";
import type { CommandMarkIconName } from "./commandSummary.logic";

export const COMMAND_MARK_ICONS: Record<CommandMarkIconName, LucideIcon> = {
  history: HistoryIcon,
  "git-pull-request": PullRequestGlyph.pullRequest,
  "git-branch": GitBranchIcon,
  layers: LayersIcon,
  route: RouteIcon,
  plug: PlugIcon,
};
