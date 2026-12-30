import { createFileRoute } from "@tanstack/react-router";

import { BoardView } from "../society/BoardView";

export const Route = createFileRoute("/_chat/board")({
  component: BoardView,
});
