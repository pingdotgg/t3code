import { TerminalIcon } from "lucide-react";

import { Tooltip, TooltipPopup, TooltipTrigger } from "../../ui/tooltip";

export function CommandNoteRow({ text }: { readonly text: string }) {
  return (
    <div className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
      <TerminalIcon aria-hidden="true" className="size-3.5 shrink-0" />
      <Tooltip>
        <TooltipTrigger render={<span className="min-w-0 truncate" />}>{text}</TooltipTrigger>
        <TooltipPopup side="top" className="whitespace-pre-wrap">
          {text}
        </TooltipPopup>
      </Tooltip>
    </div>
  );
}
