import type { ChangeRequestTerminology } from "@t3tools/client-runtime/source-control-clients";
import type { EnvironmentId, PullRequestRef, PullRequestStackMembership } from "@t3tools/contracts";
import { T, useGT, Var, select } from "gt-react";
import { useState } from "react";
import { usePullRequestStack } from "~/state/usePullRequestStack";
import { Menu, MenuTrigger, MenuPopup, MenuGroup, MenuGroupLabel, MenuItem } from "../ui/menu";
import { PullRequestStackLayers } from "./PullRequestStackLayers";
import { PullRequestStackHeader } from "./PullRequestStackHeader";
import { PullRequestGlyph } from "./pullRequestIcons";
import { changeRequestTermKind } from "./changeRequestTerm";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

// Mount only on open to avoid per-row stack fetches.
function StackBody({
  environmentId,
  reference,
  onSelect,
  stackNumber,
  terminology,
}: {
  environmentId: EnvironmentId;
  reference: PullRequestRef;
  onSelect: (reference: PullRequestRef) => void;
  stackNumber: number;
  terminology: ChangeRequestTerminology;
}) {
  const gt = useGT();
  const query = usePullRequestStack(environmentId, reference);
  if (query.data !== null) {
    return (
      <>
        <PullRequestStackHeader
          number={query.data.number}
          terminology={terminology}
          size={query.data.layers.length}
          notice={query.notice}
          stale={!!query.error}
        />
        {query.error ? (
          <MenuItem onClick={query.refresh}>
            <T>Retry stack refresh</T>
          </MenuItem>
        ) : null}
        <PullRequestStackLayers
          stack={query.data}
          terminology={terminology}
          reference={reference}
          onSelect={onSelect}
          syncedAt={query.dataUpdatedAt}
        />
      </>
    );
  }
  return (
    <>
      <PullRequestStackHeader number={stackNumber} terminology={terminology} />
      <MenuGroupLabel>
        {query.error ??
          (query.isPending
            ? gt`Loading stack…`
            : gt`This ${select(
                { term: changeRequestTermKind(terminology) },
                {
                  mr: "merge request",
                  cr: "change request",
                  other: "pull request",
                },
              )} is no longer in a stack.`)}
      </MenuGroupLabel>
    </>
  );
}

export function PullRequestStackPopover({
  environmentId,
  reference,
  membership,
  terminology,
  onSelect,
}: {
  environmentId: EnvironmentId;
  reference: PullRequestRef;
  membership: PullRequestStackMembership;
  terminology: ChangeRequestTerminology;
  onSelect: (reference: PullRequestRef) => void;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  return (
    <Menu open={open} onOpenChange={setOpen}>
      <SharedTooltipTrigger
        render={
          <MenuTrigger
            nativeButton={false}
            render={
              <span
                role="button"
                tabIndex={0}
                className="inline-flex shrink-0 cursor-pointer items-center gap-1 text-meta text-muted-foreground"
              />
            }
            aria-label={gt`Stack ${{ number: membership.number }}, layer ${{ position: membership.position }} of ${{ size: membership.size }}`}
            onClick={(event) => event.stopPropagation()}
            onKeyDown={(event) => event.stopPropagation()}
          >
            <PullRequestGlyph.stack aria-hidden className="size-3" />
            {membership.position}/{membership.size}
          </MenuTrigger>
        }
        label={
          <>
            <T>
              View stack #<Var>{membership.number}</Var>, layer <Var>{membership.position}</Var> of{" "}
              <Var>{membership.size}</Var>
            </T>
          </>
        }
      />
      <MenuPopup
        align="start"
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => event.stopPropagation()}
      >
        <MenuGroup>
          {open ? (
            <StackBody
              environmentId={environmentId}
              reference={reference}
              stackNumber={membership.number}
              terminology={terminology}
              onSelect={(target) => {
                setOpen(false);
                onSelect(target);
              }}
            />
          ) : null}
        </MenuGroup>
      </MenuPopup>
    </Menu>
  );
}
