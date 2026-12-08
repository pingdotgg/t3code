import { createFileRoute } from "@tanstack/react-router";
import { WorkstreamPage } from "../mtalk/workstreams/Page";
function Page() {
  return <WorkstreamPage ungrouped />;
}
export const Route = createFileRoute("/_chat/workstreams_/ungrouped")({ component: Page });
