import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useGT } from "gt-react";

import { useThreadShell } from "../../state/entities";
import { useForkBot } from "../../state/forkBots";
import { ForkBotIcon } from "../Sidebar.forkBots";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

/** fork: bots. A thread a bot owns carries that bot's icon; hovering names the bot. */
export function ForkThreadOwnerMark(props: {
  readonly environmentId: EnvironmentId;
  readonly ownerThreadId: ThreadId;
}) {
  const gt = useGT();
  const owner = useThreadShell(scopeThreadRef(props.environmentId, props.ownerThreadId));
  const bot = useForkBot(props.environmentId, owner?.botId ?? null);
  if (owner === null) return null;
  const label = gt`Owned by ${{ bot: bot?.name ?? owner.title }}`;
  return (
    <Tooltip>
      <TooltipTrigger
        render={<span role="img" aria-label={label} className="inline-flex shrink-0 opacity-70" />}
      >
        <ForkBotIcon bot={bot} className="size-3.5" />
      </TooltipTrigger>
      <TooltipPopup side="top">{label}</TooltipPopup>
    </Tooltip>
  );
}
