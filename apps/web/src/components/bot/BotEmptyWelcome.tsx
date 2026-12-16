import type { BotIconId } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { T, msg, useGT, useMessages } from "gt-react";

import { Button } from "../ui/button";
import { BotPetIcon } from "./BotPetIcon";

const STARTER_PROMPTS = [
  msg`Summarize my active threads and blockers`,
  msg`Check open pull requests and failing checks`,
  msg`How should I use @mentions and supervision?`,
] as const;

export interface BotEmptyWelcomeProps {
  readonly botName: string;
  readonly botIcon: BotIconId;
  readonly globalSupervision: boolean;
  readonly onSelectPrompt: (prompt: string) => void;
}

export function BotEmptyWelcome({
  botName,
  botIcon,
  globalSupervision,
  onSelectPrompt,
}: BotEmptyWelcomeProps) {
  const gt = useGT();
  const m = useMessages();
  return (
    <div data-bot-empty-welcome className="flex max-w-sm flex-col items-center gap-4 text-center">
      <div className="flex flex-col items-center gap-1.5">
        <div className="flex items-center gap-2">
          <BotPetIcon icon={botIcon} iconClassName="size-7" />
          <span className="text-base font-semibold text-foreground">{botName}</span>
        </div>
        <p className="text-sm text-muted-foreground">
          <T>
            Dispatch tasks across projects, watch pull requests, and handle approvals from one
            conversation.
          </T>
        </p>
      </div>
      <div className="flex w-full flex-col gap-2">
        {STARTER_PROMPTS.map((prompt) => {
          const text = m(prompt);
          return (
            <Button key={text} size="sm" variant="outline" onClick={() => onSelectPrompt(text)}>
              {text}
            </Button>
          );
        })}
      </div>
      <div className="flex flex-wrap items-center justify-center gap-x-2 gap-y-1 text-2xs text-muted-foreground">
        <span>{globalSupervision ? gt`Global supervision` : gt`Mention supervision`}</span>
        <span aria-hidden>·</span>
        <Link
          to="/settings/bot"
          className="font-medium underline-offset-4 hover:text-foreground hover:underline"
        >
          {gt`${{ name: botName }} settings`}
        </Link>
      </div>
    </div>
  );
}
