import type { McpAppId } from "@t3tools/client-runtime/bot-apps";

import chatgpt from "../../../../mobile/assets/bot-logos/chatgpt.png";
import claude from "../../../../mobile/assets/bot-logos/claude.png";
import gemini from "../../../../mobile/assets/bot-logos/gemini.png";
import grokBot from "../../../../mobile/assets/bot-logos/grokbot.png";
import hermesAgent from "../../../../mobile/assets/bot-logos/hermes.png";
import instinct from "../../../../mobile/assets/bot-logos/instinct.png";
import muse from "../../../../mobile/assets/bot-logos/muse.png";
import openbot from "../../../../mobile/assets/bot-logos/openbot.png";
import openclaw from "../../../../mobile/assets/bot-logos/openclaw.png";
import poke from "../../../../mobile/assets/bot-logos/poke.png";

export const BOT_LOGOS: Record<McpAppId, typeof chatgpt> = {
  chatgpt,
  claude,
  gemini,
  "grok-bot": grokBot,
  "hermes-agent": hermesAgent,
  instinct,
  muse,
  openbot,
  openclaw,
  poke,
};
