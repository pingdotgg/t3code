import { useGT, useMessages } from "gt-react";
import { PencilIcon } from "lucide-react";
import { use } from "react";

import { TimelineRowCtx } from "../../components/chat/timelineRowContext";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../components/ui/tooltip";
import { formatChatTimestampTooltip } from "../../timestampFormat";

function EditedMarkBadge({ editedAt }: { readonly editedAt: string }) {
  const gt = useGT();
  const m = useMessages();
  const { timestampFormat } = use(TimelineRowCtx);
  return (
    <div className="mt-0.5 flex">
      <Tooltip>
        <TooltipTrigger
          render={
            <span className="inline-flex select-none items-center gap-1 text-2xs text-muted-foreground" />
          }
        >
          <PencilIcon className="size-2.5" />
          {gt`Edited`}
        </TooltipTrigger>
        <TooltipPopup>{formatChatTimestampTooltip(editedAt, timestampFormat, m)}</TooltipPopup>
      </Tooltip>
    </div>
  );
}

export function EditedMark(props: { readonly editedAt: string | undefined }) {
  if (props.editedAt === undefined) return null;
  return <EditedMarkBadge editedAt={props.editedAt} />;
}
