import { createFileRoute } from "@tanstack/react-router";

// Renamed to /settings/ping; the settings route redirects old links.
export const Route = createFileRoute("/_chat/settings/messaging")({});
