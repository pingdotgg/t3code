import type {
  EnvironmentId,
  SlackConversationRef,
  SlackConversationSummary,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { AtSignIcon } from "lucide-react";
import type { JSX } from "react";

import { Button } from "~/components/ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";

import { useMentionSlackInComposer } from "./useMentionSlackInComposer";

export function SlackMentionButton({
  variant,
  ...input
}: {
  readonly environmentId: EnvironmentId;
  readonly conversation: SlackConversationRef;
  readonly summary: SlackConversationSummary;
  readonly permalink: string | null;
  readonly variant: "filled" | "icon";
}): JSX.Element {
  const gt = useGT();
  const mention = useMentionSlackInComposer();
  const label = gt("Mention in composer");
  const onClick = () => mention(input);

  if (variant === "filled") {
    return (
      <Button size="sm" onClick={onClick}>
        <AtSignIcon aria-hidden />
        {label}
      </Button>
    );
  }

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button size="icon-xs" variant="ghost-muted" aria-label={label} onClick={onClick} />
        }
      >
        <AtSignIcon aria-hidden className="size-3.5" />
      </TooltipTrigger>
      <TooltipPopup>{label}</TooltipPopup>
    </Tooltip>
  );
}
