import type { CommandView } from "@t3tools/shared/commandViews";

import { DpDigestView } from "./DpDigestView";
import { DpInitiativeView } from "./DpInitiativeView";
import { GlabMergeRequestView } from "./GlabMergeRequestView";
import { GatewayToolView } from "./GatewayToolView";
import { GlabPipelineView } from "./GlabPipelineView";
import { JiraIssueView } from "./JiraIssueView";
import { RecallView } from "./RecallView";
import { SlackSearchView } from "./SlackSearchView";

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
    case "recall.turns":
    case "recall.find":
      return <RecallView view={view} />;
    case "mcp-gateway.call":
      switch (view.kind) {
        case "jiraIssue":
          return <JiraIssueView view={view} />;
        case "slackSearch":
          return <SlackSearchView view={view} />;
        case "generic":
          return <GatewayToolView view={view} />;
      }
  }
}
