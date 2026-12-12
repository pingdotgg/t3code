import { createFileRoute } from "@tanstack/react-router";
import { ForkBotsMapPage } from "../components/ForkBotsMapPage";

// fork: bots
export const Route = createFileRoute("/_chat/bots/map")({ component: ForkBotsMapPage });
