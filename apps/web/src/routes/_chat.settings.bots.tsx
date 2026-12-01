import { createFileRoute } from "@tanstack/react-router";
import { ForkBotsSettings } from "../components/settings/ForkBotsSettings";

// fork: bots
export const Route = createFileRoute("/_chat/settings/bots")({ component: ForkBotsSettings });
