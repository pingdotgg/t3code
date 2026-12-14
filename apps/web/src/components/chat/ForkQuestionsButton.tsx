import { forkQuestionsPrompt } from "@t3tools/client-runtime/state/fork-bots";
import { useGT } from "gt-react";
import { DoorOpenIcon, MessageCircleQuestionIcon } from "lucide-react";

import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

// ChatComposer imports it from here, so its fork hook stays one line.
export { forkQuestionsPrompt };

export function ForkQuestionsButton(props: {
  readonly bot: boolean;
  readonly disabled: boolean;
  readonly onSend: () => void;
}) {
  const gt = useGT();
  const command = forkQuestionsPrompt(props.bot ? "bot" : null);
  const label = props.bot
    ? gt`Start a session with this bot (${{ command }})`
    : gt`Work through my questions (${{ command }})`;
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
        {props.disabled ? gt`${{ label }}. Clear the draft first.` : label}
      </TooltipPopup>
    </Tooltip>
  );
}
