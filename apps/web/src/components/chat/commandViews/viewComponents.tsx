import type { CommandView } from "@t3tools/shared/commandViews";

import { DpDigestView } from "./DpDigestView";
import { DpInitiativeView } from "./DpInitiativeView";
import { GlabMergeRequestView } from "./GlabMergeRequestView";
import { GlabPipelineView } from "./GlabPipelineView";

export function CommandViewBody({ view }: { readonly view: CommandView }) {
  switch (view.view) {
    case "glab.mr.view":
      return <GlabMergeRequestView view={view} />;
    case "glab.ci.get":
    case "glab.ci.status":
      return <GlabPipelineView view={view} />;
    case "dp.pair.digest":
      return <DpDigestView view={view} />;
    case "dp.initiative.show":
      return <DpInitiativeView view={view} />;
  }
}
