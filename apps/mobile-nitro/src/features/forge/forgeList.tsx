import { useAtomValue } from "@effect/atom-react";
import { createElement } from "react";

import { lazyScreen } from "../../navigation/lazyScreen.ts";
import { forgeListAtom } from "./forgeListState.ts";

export {
  forgeListAtom,
  selectForgeList,
  useForgeListTitle,
  type ForgeList,
} from "./forgeListState.ts";

declare function require(id: string): unknown;

const getPullRequestsScreen = lazyScreen(
  () =>
    (
      require("../pull-requests/PullRequestsScreen.tsx") as typeof import("../pull-requests/PullRequestsScreen.tsx")
    ).PullRequestsScreen,
);
const getIssuesScreen = lazyScreen(
  () =>
    (require("../issues/IssuesScreen.tsx") as typeof import("../issues/IssuesScreen.tsx"))
      .IssuesScreen,
);
const getWorkflowsScreen = lazyScreen(
  () =>
    (
      require("../workflows/WorkflowsScreen.tsx") as typeof import("../workflows/WorkflowsScreen.tsx")
    ).WorkflowsScreen,
);

/** The forge tab root: pull requests, issues, or workflows, switched from the title menu. */
export function ForgeListScreen() {
  const list = useAtomValue(forgeListAtom);
  if (list === "workflows") return createElement(getWorkflowsScreen());
  return createElement(list === "pulls" ? getPullRequestsScreen() : getIssuesScreen());
}
