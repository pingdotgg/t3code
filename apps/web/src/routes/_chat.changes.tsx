import { createFileRoute } from "@tanstack/react-router";

import { ChangesBoardPage } from "../components/changes/ChangesBoardPage";

export const Route = createFileRoute("/_chat/changes")({
  component: ChangesBoardPage,
});
