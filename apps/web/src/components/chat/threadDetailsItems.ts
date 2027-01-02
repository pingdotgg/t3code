import {
  THREAD_DETAILS_BLOCKS as CORE_BLOCKS,
  THREAD_DETAILS_GROUPS as CORE_GROUPS,
  THREAD_DETAILS_ITEMS as CORE_ITEMS,
  type ThreadDetailsBlockId,
  type ThreadDetailsGroupId,
  type ThreadDetailsItemId,
} from "@t3tools/client-runtime/state/threadDetailsItems";
import { msg } from "gt-react";
import {
  ActivityIcon,
  ChartNoAxesColumnIcon,
  CodeXmlIcon,
  CpuIcon,
  FolderIcon,
  FolderGit2Icon,
  GaugeIcon,
  GitBranchIcon,
  GitForkIcon,
  ListChecksIcon,
  MessagesSquareIcon,
  MonitorIcon,
  ServerIcon,
  DiffIcon,
  TerminalIcon,
  UsersIcon,
  WorkflowIcon,
} from "lucide-react";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";

// Non-rendering settings logic and id tables live in client-runtime; this module adds the
// localized labels for web rendering and re-exports the shared helpers for existing callers.
export {
  isDefaultThreadDetailsCollapsedGroups,
  isDefaultThreadDetailsOrder,
  isDefaultThreadDetailsVisibility,
  moveThreadDetailsBlock,
  RESET_THREAD_DETAILS_ITEMS,
  resolveThreadDetailsCardRuns,
  resolveThreadDetailsCollapsedGroups,
  resolveThreadDetailsGroupCounts,
  resolveThreadDetailsOrder,
  resolveThreadDetailsVisibility,
  setThreadDetailsCollapsedGroup,
  setThreadDetailsItem,
  THREAD_DETAILS_CARD_GROUP_BLOCKS,
} from "@t3tools/client-runtime/state/threadDetailsItems";
export type {
  ThreadDetailsBlockId,
  ThreadDetailsGroupId,
  ThreadDetailsItemId,
  ThreadDetailsVisibility,
} from "@t3tools/client-runtime/state/threadDetailsItems";

const ITEM_LABELS = {
  environment: msg("Environment"),
  workspace: msg("Local checkout or worktree"),
  openIn: msg("Open in editor"),
  scripts: msg("Project scripts"),
  branch: msg("Branch and pull request"),
  gitActions: msg("Git actions"),
  repositories: msg("Repositories"),
  changes: msg({ context: "thread details item: version control changes" })`Changes`,
  servers: msg({ context: "thread details item: running dev servers" })`Servers`,
  automations: msg("Automations"),
  lineage: msg({ context: "thread details item: parent and child agents" })`Lineage`,
  sideChats: msg("Side chats"),
  tasks: msg("Agent tasks"),
  usage: msg("Usage limits"),
  context: msg("Context window"),
  machineLoad: msg({ context: "thread details item: CPU, memory and disk use" })`Machine load`,
} as const satisfies Record<ThreadDetailsItemId, unknown>;

export const THREAD_DETAILS_ITEMS = CORE_ITEMS.map((item) => ({
  ...item,
  label: ITEM_LABELS[item.id],
  Icon: {
    environment: MonitorIcon,
    workspace: FolderIcon,
    openIn: CodeXmlIcon,
    scripts: TerminalIcon,
    branch: PullRequestGlyph.pullRequest,
    gitActions: TerminalIcon,
    repositories: FolderGit2Icon,
    changes: DiffIcon,
    servers: ServerIcon,
    automations: WorkflowIcon,
    tasks: ListChecksIcon,
    lineage: GitForkIcon,
    sideChats: MessagesSquareIcon,
    usage: GaugeIcon,
    context: ChartNoAxesColumnIcon,
    machineLoad: CpuIcon,
  }[item.id],
}));

const GROUP_LABELS = {
  workspace: msg("Workspace"),
  versionControl: msg("Version control"),
  activity: msg("Activity"),
  relationships: msg("Relationships"),
  usage: msg("Usage"),
} as const satisfies Record<ThreadDetailsGroupId, unknown>;

export const THREAD_DETAILS_GROUPS = CORE_GROUPS.map((group) => ({
  ...group,
  label: GROUP_LABELS[group.id],
  Icon: {
    workspace: FolderIcon,
    versionControl: GitBranchIcon,
    activity: ActivityIcon,
    relationships: UsersIcon,
    usage: GaugeIcon,
  }[group.id],
}));

const BLOCK_LABELS = {
  environment: msg("Environment"),
  workspace: msg("Local checkout or worktree"),
  openIn: msg("Open in editor"),
  scripts: msg("Project scripts"),
  branch: msg("Branch and pull request"),
  git: msg("Git actions"),
  repositories: msg("Repositories"),
  servers: msg({ context: "thread details item: running dev servers" })`Servers`,
  automations: msg("Automations"),
  relationships: msg("Lineage and side chats"),
  tasks: msg("Agent tasks"),
  usage: msg("Usage limits"),
  context: msg("Context window"),
  machineLoad: msg({ context: "thread details item: CPU, memory and disk use" })`Machine load`,
} as const satisfies Record<ThreadDetailsBlockId, unknown>;

export const THREAD_DETAILS_BLOCKS = CORE_BLOCKS.map((block) => ({
  ...block,
  label: BLOCK_LABELS[block.id],
}));
