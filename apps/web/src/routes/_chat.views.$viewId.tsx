import { createFileRoute } from "@tanstack/react-router";

import { LinkedViewPage } from "../components/views/LinkedViewPage";

export const Route = createFileRoute("/_chat/views/$viewId")({
  component: LinkedViewPage,
});
