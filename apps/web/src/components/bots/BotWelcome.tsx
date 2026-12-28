import type { Bot } from "@t3tools/contracts/bots";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { T, useGT } from "gt-react";
import { ArrowUpLeftIcon } from "lucide-react";

import { Button } from "../ui/button";
import { botAvatarProps } from "./botConversation";
import { BotAvatar, botPreviewText, type BotSpriteState } from "./botPresentation";

export function BotWelcome({
  environmentId,
  bot,
  botState,
  canSuggest,
  onSuggest,
  onResumeLatest,
}: {
  environmentId: EnvironmentId;
  bot: Bot;
  botState: BotSpriteState;
  canSuggest: boolean;
  onSuggest: (prompt: string) => void;
  onResumeLatest?: (() => void) | undefined;
}) {
  const gt = useGT();
  const instructions = bot.instructions.trim();
  function firstPrompt() {
    if (/\b(inbox|e?mails?)\b/i.test(instructions)) return gt`Which messages need a reply today?`;
    if (/\b(calendar|meetings?|schedule)\b/i.test(instructions))
      return gt`Help me prepare for my next meeting.`;
    if (/\b(code|pull requests?|repository|bugs?)\b/i.test(instructions))
      return gt`What changed in this project recently?`;
    if (/\b(reports?|summari[sz]e|updates?|notes)\b/i.test(instructions))
      return gt`Summarize this week’s highlights.`;
    return gt`What can you help me with?`;
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-6 py-8">
      <div className="my-auto flex flex-col items-center text-center">
        <BotAvatar
          {...botAvatarProps(bot, environmentId)}
          state={botState}
          size="xl"
          interactive
          className="mb-4 size-20"
        />
        <h2 className="max-w-full text-xl font-semibold tracking-tight text-foreground [overflow-wrap:anywhere]">
          {bot.name}
        </h2>
        <p className="mt-1.5 line-clamp-3 max-w-md text-sm leading-relaxed whitespace-pre-line text-muted-foreground [overflow-wrap:anywhere]">
          {instructions
            ? botPreviewText(bot)
            : gt`Send a message to start a conversation with this bot. It uses its allowed tools without asking; see what it can do in Settings.`}
        </p>
        {canSuggest ? (
          <div className="mt-6 flex max-w-full flex-col gap-2">
            {[firstPrompt(), gt`What do you need from me to get started?`].map((prompt) => (
              <Button
                key={prompt}
                variant="outline"
                size="multiline"
                onClick={() => onSuggest(prompt)}
              >
                <ArrowUpLeftIcon aria-hidden className="size-4" />
                <span className="flex-1 text-start">{prompt}</span>
              </Button>
            ))}
          </div>
        ) : null}
        {!bot.enabled ? (
          <p className="mt-3 text-sm text-muted-foreground">
            <T>This bot is turned off. Enable it in Bot details to start a conversation.</T>
          </p>
        ) : null}
        {onResumeLatest ? (
          <Button variant="ghost" className="mt-3" onClick={onResumeLatest}>
            <T>Back to latest chat</T>
          </Button>
        ) : null}
      </div>
    </div>
  );
}
