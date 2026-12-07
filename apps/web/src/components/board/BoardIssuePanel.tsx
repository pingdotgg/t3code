import type { BoardCard, EnvironmentId, ProjectId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { XIcon } from "lucide-react";

import { IssueDetailPanel } from "~/components/issue/IssueDetailPanel";
import { Button } from "~/components/ui/button";

export function BoardIssuePanel(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly card: BoardCard;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const { card } = props;
  return (
    <aside className="flex min-h-0 w-[min(36rem,45vw)] shrink-0 flex-col border-l">
      <div className="flex justify-end border-b px-2 py-1">
        <Button size="icon-sm" variant="ghost" aria-label={gt`Close`} onClick={props.onClose}>
          <XIcon />
        </Button>
      </div>
      <IssueDetailPanel
        key={card.id}
        environmentId={props.environmentId}
        reference={{
          projectId: props.projectId,
          tracker: card.tracker,
          host: card.host,
          scope: card.scope,
          key: card.key,
        }}
      />
    </aside>
  );
}
