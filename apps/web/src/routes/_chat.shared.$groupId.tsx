import { createFileRoute } from "@tanstack/react-router";

// _chat owns the shared thread's pane; omitting component avoids fetching an empty chunk on entry.
export const Route = createFileRoute("/_chat/shared/$groupId")({});
