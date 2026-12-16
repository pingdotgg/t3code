import { useAtomValue } from "@effect/atom-react";

import { IssuesScreen } from "../issues/IssuesScreen.tsx";
import { PullRequestsScreen } from "../pull-requests/PullRequestsScreen.tsx";
import { WorkflowsScreen } from "../workflows/WorkflowsScreen.tsx";
import { forgeListAtom } from "./forgeList.tsx";

/** The forge tab root: pull requests, issues, or workflows, switched from the title menu. */
export function ForgeListScreen() {
  const list = useAtomValue(forgeListAtom);
  if (list === "workflows") return <WorkflowsScreen />;
  return list === "pulls" ? <PullRequestsScreen /> : <IssuesScreen />;
}
