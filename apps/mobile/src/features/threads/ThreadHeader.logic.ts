import { effectiveBotName, type BotIconId } from "@t3tools/contracts";
import {
  botNativeIosSfSymbol,
  botSymbolName,
  isMobileBotSupervisionEligible,
  isMobileThreadSupervisedByBot,
} from "../bot/bot.logic";

export interface ThreadHeaderBotMenuAction {
  readonly id: "bot:pause" | "bot:resume";
  readonly action: "pause" | "resume";
  readonly botName: string;
  readonly icon: string;
  readonly disabled: boolean;
}

export function resolveThreadHeaderBotMenuAction(input: {
  readonly draft: boolean;
  readonly thread: Parameters<typeof isMobileBotSupervisionEligible>[0] | null;
  readonly settings:
    | (Parameters<typeof isMobileBotSupervisionEligible>[1] &
        Parameters<typeof isMobileThreadSupervisedByBot>[1] & {
          readonly botName?: string | null;
          readonly botIcon?: BotIconId | null;
        })
    | null;
  readonly platformOs: string;
  readonly canUpdateBotSettings: boolean;
  readonly isUpdatingBotSupervision: boolean;
}): ThreadHeaderBotMenuAction | null {
  if (input.draft || input.thread === null || input.settings === null) return null;
  if (!isMobileBotSupervisionEligible(input.thread, input.settings)) return null;
  const isSupervised = isMobileThreadSupervisedByBot(input.thread.id, input.settings);
  const botName = effectiveBotName(input.settings.botName);
  const botIcon = input.settings.botIcon;
  // Android's native menu wants Tabler names; iOS wants an SF Symbol (`cpu` for the robot).
  const botMenuItemIcon =
    input.platformOs === "ios" ? botNativeIosSfSymbol(botIcon) : botSymbolName(botIcon);
  return {
    id: isSupervised ? "bot:pause" : "bot:resume",
    action: isSupervised ? "pause" : "resume",
    botName,
    icon: isSupervised ? "eye.slash" : botMenuItemIcon,
    disabled: !input.canUpdateBotSettings || input.isUpdatingBotSupervision,
  };
}
