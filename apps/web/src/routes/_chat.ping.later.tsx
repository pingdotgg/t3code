import { createFileRoute } from "@tanstack/react-router";
import { PingLaterPage } from "../components/teamRelay/ping/PingLater";

export const Route = createFileRoute("/_chat/ping/later")({
  component: PingLaterPage,
});
