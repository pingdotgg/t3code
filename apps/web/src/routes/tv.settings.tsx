import { createFileRoute } from "@tanstack/react-router";
import { TvSettingsPage } from "~/components/tv/TvSettingsPage";

export const Route = createFileRoute("/tv/settings")({ component: TvSettingsPage });
