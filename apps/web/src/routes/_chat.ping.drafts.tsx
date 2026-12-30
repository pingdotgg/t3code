import { createFileRoute } from "@tanstack/react-router";
import { PingDraftsPage } from "../components/teamRelay/ping/PingDrafts";

export const Route = createFileRoute("/_chat/ping/drafts")({
  component: PingDraftsPage,
});
