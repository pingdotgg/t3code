import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { SquarePenIcon } from "lucide-react";

import { useNewThreadHandler } from "~/hooks/useHandleNewThread";
import { useEnvironmentScope } from "~/state/session";

import { Button } from "../ui/button";
import { startIssueThread, type IssueThreadSource } from "./issueThreadStart";

export function IssueStartThreadButton({ issue }: { issue: IssueThreadSource }) {
  const gt = useGT();
  const canOperate = useEnvironmentScope(issue.environmentId, AuthOrchestrationOperateScope);
  const newThread = useNewThreadHandler();
  if (!canOperate) return null;

  const label = gt`Work on this in a new thread`;
  return (
    <Button
      size="icon-xs"
      variant="ghost"
      aria-label={label}
      title={label}
      onClick={() => void startIssueThread(newThread, issue)}
    >
      <SquarePenIcon aria-hidden />
    </Button>
  );
}
