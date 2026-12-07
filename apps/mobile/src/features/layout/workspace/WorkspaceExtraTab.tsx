import type { ReactNode } from "react";
import { type NavigationTab } from "./navigation-tab-order";
import { NativeStackScreenOptions } from "../../../native/StackHeader";
import { UsageRouteScreen } from "../../usage/UsageRouteScreen";
import { WorkflowsScreen } from "../../workflows/WorkflowsScreen";
// BEGIN LILBOT-HOOK: bots-tab
import { BotsTabScreen } from "../../bots/BotsTabScreen";
// END LILBOT-HOOK

export function WorkspaceExtraTab(props: {
  // LILBOT-HOOK: bots-tab
  readonly tab: Extract<NavigationTab, "usage" | "workflows" | "bots">;
  readonly headerTrailing?: ReactNode;
}) {
  return (
    <>
      <NativeStackScreenOptions options={{ headerSearchBarOptions: undefined }} />
      {/* LILBOT-HOOK: bots-tab */}
      {props.tab === "bots" ? (
        <BotsTabScreen />
      ) : props.tab === "workflows" ? (
        <WorkflowsScreen />
      ) : (
        <UsageRouteScreen workspace headerTrailing={props.headerTrailing} />
      )}
    </>
  );
}
