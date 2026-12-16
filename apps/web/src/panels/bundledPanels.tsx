import { msg } from "gt-react";
import { FileDiff, Files, Globe2, Puzzle, Smartphone, TerminalSquare } from "lucide-react";
import { Suspense, type ComponentType } from "react";

import { PullRequestGlyph } from "~/components/pullRequest/pullRequestIcons";

import { PullRequestPanelPending } from "./pullRequest/PullRequestPanelPending";
import { createPanelRegistry, type PanelMetadata, type PanelProps } from "./panelRegistry";

const bundledPanels = createPanelRegistry([
  {
    id: "diff",
    title: msg("Diff"),
    icon: FileDiff,
    launcherKey: "D",
    unavailableHint: msg("Available for Git repositories."),
    unavailableReason: msg("Diff is only available for server threads in Git repositories."),
    load: () => import("~/components/DiffPanel"),
  },
  {
    id: "preview",
    title: msg("Browser"),
    icon: Globe2,
    launcherKey: "B",
    unavailableHint: msg("Only available in the desktop app."),
    unavailableReason: msg("Browser previews are only available in the T3 Code desktop app."),
    load: () => import("./preview/PreviewSidePanel"),
  },
  {
    id: "terminal",
    title: msg("Terminal"),
    icon: TerminalSquare,
    launcherKey: "T",
    unavailableHint: msg("Available when a project is open."),
    unavailableReason: msg("Terminal surfaces are only available from a project thread."),
    load: () => import("./terminal/TerminalSidePanel"),
  },
  {
    id: "device",
    title: msg("Device"),
    icon: Smartphone,
    launcherKey: "M",
    unavailableHint: msg("Available from a thread."),
    unavailableReason: msg("Devices are only available from a thread."),
    load: () => import("~/components/device/DevicePanel"),
  },
  {
    id: "pull-request",
    title: msg("Pull request"),
    icon: PullRequestGlyph.pullRequest,
    launcherKey: "P",
    unavailableHint: msg("No pull request on this branch yet."),
    unavailableReason: msg("This thread's branch has no pull request yet."),
    // The detail's code is large; the first open would otherwise show an empty panel.
    fallback: <PullRequestPanelPending label={msg("Loading pull request")} />,
    load: () => import("./pullRequest/PullRequestSidePanel"),
  },
  {
    id: "pull-requests",
    title: msg("Linked pull requests"),
    icon: PullRequestGlyph.link,
    launcherKey: "L",
    unavailableHint: msg("No linked pull requests available."),
    unavailableReason: msg("No linked pull requests are available for this thread."),
    fallback: <PullRequestPanelPending label={msg("Loading pull requests")} />,
    load: () => import("./pullRequest/PullRequestsSidePanel"),
  },
  {
    id: "files",
    title: msg("Files"),
    icon: Files,
    launcherKey: "F",
    unavailableHint: msg("Available when a project is open."),
    unavailableReason: msg("Files are only available when a project is open."),
    load: () => import("~/components/files/FilePreviewPanel"),
  },
  {
    // One definition hosts every plugin view. Its launcher rows and tab titles come from the
    // environment's views snapshot, so it has no letter of its own.
    id: "plugin-view",
    title: msg("Plugin view"),
    icon: Puzzle,
    launcherKey: "",
    unavailableHint: msg("Available when an enabled plugin offers a view."),
    unavailableReason: msg(
      "Plugin views appear when an enabled plugin in this environment offers one.",
    ),
    load: () => import("./pluginView/PluginViewSidePanel"),
  },
]);

export type SidePanelId = (typeof bundledPanels.definitions)[number]["id"];

/** Panels the launcher lists by their own definition; plugin views are listed per view. */
export type LauncherSidePanelId = Exclude<SidePanelId, "plugin-view">;

/** Metadata for launchers and tabs; reading it never loads a panel body. */
export function getSidePanelMetadata(id: SidePanelId): PanelMetadata {
  return bundledPanels.get(id);
}

type SidePanel = ReturnType<typeof bundledPanels.get>;
type SidePanelPropKey = SidePanel extends infer Panel
  ? Panel extends SidePanel
    ? keyof PanelProps<Panel>
    : never
  : never;

/**
 * One member per registered id. Other panels' prop keys are forbidden on each
 * member, so a widened id cannot carry props the selected panel does not take.
 */
type RegisteredSidePanelProps = SidePanel extends infer Panel
  ? Panel extends SidePanel
    ? { id: Panel["id"] } & PanelProps<Panel> & {
          [Key in Exclude<SidePanelPropKey, keyof PanelProps<Panel>>]?: never;
        }
    : never
  : never;

export function RegisteredSidePanel({ id, ...props }: RegisteredSidePanelProps) {
  const panel = bundledPanels.get(id);
  // The union caller already paired id with its props; destructuring loses that correlation.
  const Component = panel.Component as ComponentType<typeof props>;
  return (
    <Suspense fallback={panel.fallback ?? null}>
      <Component {...props} />
    </Suspense>
  );
}
