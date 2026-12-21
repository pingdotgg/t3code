import type { McpAppId } from "@t3tools/client-runtime/bot-apps";
import type { ImageSourcePropType } from "react-native";

export const BOT_LOGOS: Record<McpAppId, ImageSourcePropType> = {
  chatgpt: require("../../../assets/bot-logos/chatgpt.png"),
  claude: require("../../../assets/bot-logos/claude.png"),
  gemini: require("../../../assets/bot-logos/gemini.png"),
  "grok-bot": require("../../../assets/bot-logos/grokbot.png"),
  "hermes-agent": require("../../../assets/bot-logos/hermes.png"),
  instinct: require("../../../assets/bot-logos/instinct.png"),
  muse: require("../../../assets/bot-logos/muse.png"),
  openbot: require("../../../assets/bot-logos/openbot.png"),
  openclaw: require("../../../assets/bot-logos/openclaw.png"),
  poke: require("../../../assets/bot-logos/poke.png"),
};
