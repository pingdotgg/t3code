import { useGT } from "gt-react";
import { DoorOpenIcon, MessageCircleQuestionIcon } from "lucide-react";

import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

/** Fork: the prompt the composer's question button sends, a Claude Code skill. */
const FORK_QUESTIONS_PROMPT = "/q";
/** Fork: in a bot's thread the button starts a session with the bot instead. */
const FORK_BOT_SESSION_PROMPT = "/here";

export function forkQuestionsPrompt(botId: string | null | undefined) {
  return botId ? FORK_BOT_SESSION_PROMPT : FORK_QUESTIONS_PROMPT;
}

export function ForkQuestionsButton(props: {
  readonly bot: boolean;
  readonly disabled: boolean;
  readonly onSend: () => void;
}) {
  const gt = useGT();
  const command = props.bot ? FORK_BOT_SESSION_PROMPT : FORK_QUESTIONS_PROMPT;
  const label = props.bot
    ? gt("Start a session with this bot ({command})", { command })
    : gt("Work through my questions ({command})", { command });
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            disabled={props.disabled}
            onPointerDown={(event) => event.preventDefault()}
            onClick={props.onSend}
            aria-label={label}
          />
        }
      >
        {props.bot ? <DoorOpenIcon /> : <MessageCircleQuestionIcon />}
      </TooltipTrigger>
      <TooltipPopup>
        {props.disabled ? gt("{label}. Clear the draft first.", { label }) : label}
      </TooltipPopup>
    </Tooltip>
  );
}
