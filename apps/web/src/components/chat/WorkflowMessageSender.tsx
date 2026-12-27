import type { OrchestrationV2WorkflowOrigin } from "@t3tools/contracts/orchestrationV2";
import { Link } from "@tanstack/react-router";
import { T, Var } from "gt-react";
import { use } from "react";

import { SideThreadsOpenContext } from "../../hooks/useSideThreadTrigger";

const CLASS_NAME = "me-1 max-w-[80%] truncate text-2xs text-muted-foreground/70";

/** Names the workflow whose run sent a message, where "Sent by T3 Code" sits for server messages. */
export function WorkflowMessageSender({
  run,
  opensRun,
}: {
  run: OrchestrationV2WorkflowOrigin;
  /** False in the queue, where no client's caption opens the run. */
  opensRun: boolean;
}) {
  // A transcript read from elsewhere has nowhere to open the run.
  const canOpen = use(SideThreadsOpenContext) && opensRun;
  const label = (
    <T>
      Sent by workflow <Var>{run.workflow}</Var>
    </T>
  );
  return canOpen ? (
    <Link
      to="/workflows"
      search={{ env: run.environmentId, run: run.runId }}
      className={`${CLASS_NAME} rounded-sm hover:underline focus-visible:outline-2 focus-visible:outline-ring`}
      data-user-message-attribution="workflow"
    >
      {label}
    </Link>
  ) : (
    <p className={CLASS_NAME} data-user-message-attribution="workflow">
      {label}
    </p>
  );
}
