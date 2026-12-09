import type { EnvironmentId, IssueRef } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { PlayIcon } from "lucide-react";

import { useQuietThreadShells } from "~/state/entities";

import type { IssueThreadTarget } from "../recipes/useIssueThreadRecipe";
import { Button } from "../ui/button";
import { IssueAgentBadge } from "./IssueAgentBadge";
import { agentBadgeOf, linkedThreadsOf } from "./issueAgent.logic";

/** The detail header's "Work on this", with what the item's agent threads are doing beside it. */
export function IssueWorkOnButton({
  environmentId,
  reference,
  busy,
  onWorkOn,
}: {
  environmentId: EnvironmentId;
  reference: IssueRef & { readonly host: string };
  busy: boolean;
  onWorkOn: (target: IssueThreadTarget & { readonly host: string }) => void;
}) {
  const gt = useGT();
  const badge = agentBadgeOf(linkedThreadsOf(useQuietThreadShells(), reference));
  return (
    <>
      {badge === null ? null : <IssueAgentBadge badge={badge} className="text-3xs" />}
      <Button
        size="xs"
        variant="outline"
        aria-busy={busy || undefined}
        disabled={busy}
        onClick={() => onWorkOn({ environmentId, host: reference.host, reference })}
      >
        <PlayIcon aria-hidden className="size-3" />
        {gt`Work on this`}
      </Button>
    </>
  );
}
