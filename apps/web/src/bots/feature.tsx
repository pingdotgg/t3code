import { msg } from "gt-react";
import { BotIcon } from "lucide-react";

// The pure host module: the product entry imports this file while the
// connection runtime is still initializing, so the page loads on first render.
import { defineExperimentalWebFeature } from "../product/WebFeature";

/** Bots (Cue): the outside bots connected to Cue over MCP, and connecting more. */
export const BOTS_WEB_FEATURE = defineExperimentalWebFeature({
  id: "cue.bots.web",
  version: 1,
  navigation: [{ id: "bots", label: msg("Bots"), path: "/bots", icon: BotIcon, order: 30 }],
  routes: [{ id: "bots", path: "/bots", load: () => import("./BotsPage") }],
});
