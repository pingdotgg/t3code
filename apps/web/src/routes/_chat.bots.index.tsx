import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";
import { createFileRoute } from "@tanstack/react-router";

import { BotsIndexPage, type BotsIndexSearch } from "../components/bots/BotsIndexPage";

const sliceParam = (value: string) => value.slice(0, splitsSurrogatePair(value, 200) ? 199 : 200);

export const Route = createFileRoute("/_chat/bots/")({
  validateSearch: (raw: Record<string, unknown>): BotsIndexSearch =>
    typeof raw.env === "string" && raw.env ? { env: sliceParam(raw.env) } : {},
  component: BotsIndexPage,
});
