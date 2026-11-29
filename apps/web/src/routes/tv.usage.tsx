import { createFileRoute } from "@tanstack/react-router";
import { TvUsagePage } from "~/components/tv/TvUsagePage";

export const Route = createFileRoute("/tv/usage")({ component: TvUsagePage });
