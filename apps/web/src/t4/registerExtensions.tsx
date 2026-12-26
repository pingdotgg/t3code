import { msg } from "gt-react";

import { ArtifactsSidebarLink } from "../components/artifacts/ArtifactsSidebarLink";
import { MissionControlSidebarLink } from "../components/team/MissionControlSidebarLink";
import { t4ExtensionSlots } from "./T4ExtensionSlots";

/** T4's own additions to shared screens. The slot outlets load this once. */
t4ExtensionSlots.register("sidebar-section", {
  id: "t4.team.mission-control",
  placement: "above-projects",
  order: 50,
  label: msg("Mission Control"),
  isVisible: ({ isSearchingThreads }) => !isSearchingThreads,
  render: ({ pathname }) => <MissionControlSidebarLink pathname={pathname} />,
});

t4ExtensionSlots.register("sidebar-section", {
  id: "t4.artifacts.library",
  placement: "above-projects",
  order: 100,
  label: msg("Artifacts"),
  isVisible: ({ isSearchingThreads }) => !isSearchingThreads,
  render: ({ pathname }) => <ArtifactsSidebarLink pathname={pathname} />,
});
