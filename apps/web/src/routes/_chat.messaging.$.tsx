import { createFileRoute } from "@tanstack/react-router";

/** Matches every old `/messaging/…` path so the parent's redirect runs for it. */
export const Route = createFileRoute("/_chat/messaging/$")({});
