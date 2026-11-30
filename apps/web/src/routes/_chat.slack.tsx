import { createFileRoute } from "@tanstack/react-router";

import { SlackPage } from "../components/slack/page/SlackPage";
import { slackPageSearchFromUrl } from "../components/slack/page/slackPage.logic";

export const Route = createFileRoute("/_chat/slack")({
  validateSearch: slackPageSearchFromUrl,
  component: SlackPage,
});
