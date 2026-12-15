import type { ComponentType } from "react";

import { BakeoffsPanel } from "./BakeoffsPanel";
import { CrewsPanel } from "./CrewsPanel";
import { ForemanPanel } from "./ForemanPanel";
import { GatesPanel } from "./GatesPanel";
import { JobsPanel } from "./JobsPanel";
import { MacsPanel } from "./MacsPanel";
import { NeedsYouPanel } from "./NeedsYouPanel";
import { ProjectsPanel } from "./ProjectsPanel";
import { PullRequestsPanel } from "./PullRequestsPanel";
import { RoutingPanel } from "./RoutingPanel";
import { SpecChatPanel } from "./SpecChatPanel";
import { TeamPanel } from "./TeamPanel";
import type { PanelProps } from "./types";

/** The panels of the page in reading order. One file per panel, so jobs never touch the same file. */
export const PANELS: ReadonlyArray<{
  readonly id: string;
  readonly Component: ComponentType<PanelProps>;
}> = [
  { id: "needs-you", Component: NeedsYouPanel },
  { id: "foreman", Component: ForemanPanel },
  { id: "jobs", Component: JobsPanel },
  { id: "crews", Component: CrewsPanel },
  { id: "team", Component: TeamPanel },
  { id: "routing", Component: RoutingPanel },
  { id: "gates", Component: GatesPanel },
  { id: "pull-requests", Component: PullRequestsPanel },
  { id: "bakeoffs", Component: BakeoffsPanel },
  { id: "spec-chat", Component: SpecChatPanel },
  { id: "projects", Component: ProjectsPanel },
  { id: "macs", Component: MacsPanel },
];
