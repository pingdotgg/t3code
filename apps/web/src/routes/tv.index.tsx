import { createFileRoute } from "@tanstack/react-router";
import { TvWorkspace } from "~/components/tv/TvWorkspace";

export const Route = createFileRoute("/tv/")({ component: TvWorkspace });
