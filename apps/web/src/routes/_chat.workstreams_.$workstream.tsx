import { createFileRoute } from "@tanstack/react-router";
import { WorkstreamPage } from "../mtalk/workstreams/Page";
function Page() {
  const { workstream } = Route.useParams();
  return <WorkstreamPage name={workstream} />;
}
export const Route = createFileRoute("/_chat/workstreams_/$workstream")({ component: Page });
