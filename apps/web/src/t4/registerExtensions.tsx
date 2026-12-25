import { msg } from "gt-react";

import { ArtifactsSidebarLink } from "../components/artifacts/ArtifactsSidebarLink";
import { t4ExtensionSlots } from "./T4ExtensionSlots";

/** T4's own additions to shared screens. The slot outlets load this once. */
t4ExtensionSlots.register("sidebar-section", {
  id: "t4.artifacts.library",
  placement: "above-projects",
  label: msg("Artifacts"),
  isVisible: ({ isSearchingThreads }) => !isSearchingThreads,
  render: ({ pathname }) => <ArtifactsSidebarLink pathname={pathname} />,
});
