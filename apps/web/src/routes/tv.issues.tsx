import { createFileRoute } from "@tanstack/react-router";
import { TvIssuesPage } from "~/components/tv/TvIssuesPage";

export const Route = createFileRoute("/tv/issues")({ component: TvIssuesPage });
