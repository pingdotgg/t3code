import { createFileRoute } from "@tanstack/react-router";

import { ThreadsPage } from "../components/capy/ThreadsPage";

export const Route = createFileRoute("/_chat/threads")({
  component: ThreadsPage,
});
