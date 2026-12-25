import { useGT, plural, part, T } from "gt-react";
import { useAtomValue } from "@effect/atom-react";
import { spaceHistoryEntries } from "@t2code/client-runtime/spaces";
import type { EnvironmentId } from "@t2code/contracts/baseSchemas";
import type { SpaceActor } from "@t2code/contracts/spaces";
import { useState } from "react";

import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { Badge } from "~/components/ui/badge";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { cn } from "~/lib/utils";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useEnvironmentQuery } from "~/state/query";
import { spacesEnvironment } from "~/state/spaces";
import { useSpacesFeatures } from "../pageActions";
import { useRelativeText } from "../SpacePageEditedBy";
import { SpacePageHistoryPane } from "./SpacePageHistoryPane";
import { spacePageHistoryAtom, type SpacePageHistoryTarget } from "./historyState";
import { useSpaceAgentActor } from "./useSpaceActorName";

type HistoryItem = ReturnType<typeof spaceHistoryEntries>[number];

function AgentLine({
  environmentId,
  actor,
}: {
  readonly environmentId: EnvironmentId;
  readonly actor: Extract<SpaceActor, { kind: "agent" }>;
}) {
  const gt = useGT();
  const { name } = useSpaceAgentActor(environmentId, actor);
  return <>{gt`by ${{ name }}`}</>;
}

function HistoryRow({
  environmentId,
  item,
  selected,
  onSelect,
}: {
  readonly environmentId: EnvironmentId;
  readonly item: HistoryItem;
  readonly selected: boolean;
  readonly onSelect: () => void;
}) {
  const gt = useGT();
  const { entry } = item;
  const when = useRelativeText(entry.createdAt);
  const disabled = !item.current && !item.restorable;
  const count = entry.blockCount;
  const row = (
    <button
      type="button"
      disabled={disabled}
      aria-current={selected ? "true" : undefined}
      onClick={onSelect}
      className={cn(
        "flex w-full flex-col items-start gap-0.5 rounded-md px-2 py-1.5 text-start text-sm outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
        selected ? "bg-accent" : "hover:bg-accent/60",
        disabled && "cursor-not-allowed opacity-50 hover:bg-transparent",
      )}
    >
      <span className="flex w-full items-center justify-between gap-2">
        <span>{when}</span>
        {item.current ? (
          <Badge variant="secondary" size="sm">
            <T>Current version</T>
          </Badge>
        ) : null}
      </span>
      <span className="text-xs text-muted-foreground">
        {entry.actor === null ? null : entry.actor.kind === "user" ? (
          gt`by you`
        ) : (
          <AgentLine environmentId={environmentId} actor={entry.actor} />
        )}
      </span>
      <span className="text-xs text-muted-foreground">
        {gt`${plural(
          { count },
          {
            one: part`${{ count }} block changed`,
            other: part`${{ count }} blocks changed`,
          },
        )}`}
      </span>
    </button>
  );
  if (!disabled) return <li>{row}</li>;
  return (
    <li>
      <Tooltip>
        <TooltipTrigger render={<span className="block" />}>{row}</TooltipTrigger>
        <TooltipPopup side="left">
          <T>Older changes are no longer kept</T>
        </TooltipPopup>
      </Tooltip>
    </li>
  );
}

export function SpacePageHistoryHost() {
  const target = useAtomValue(spacePageHistoryAtom);
  if (target === null) return null;
  return (
    <SpacePageHistoryDialog
      key={JSON.stringify([target.environmentId, target.pageId])}
      target={target}
      onClose={() => appAtomRegistry.set(spacePageHistoryAtom, null)}
    />
  );
}

function SpacePageHistoryDialog({
  target,
  onClose,
}: {
  readonly target: SpacePageHistoryTarget;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const { environmentId, pageId } = target;
  const supported = useSpacesFeatures(environmentId).pageHistory === true;
  const query = useEnvironmentQuery(
    supported
      ? spacesEnvironment.pageRevisions({ environmentId, input: { environmentId, pageId } })
      : null,
  );
  const [picked, setPicked] = useState<number | null>(null);
  const items = query.data === null ? [] : spaceHistoryEntries(query.data);
  const selected =
    items.find((item) => item.entry.revision === picked) ??
    items.find((item) => item.restorable) ??
    items[0];
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogPopup className="max-w-4xl">
        <DialogHeader>
          <DialogTitle>
            <T>Version history</T>
          </DialogTitle>
          <DialogDescription>
            <T>Restoring brings back the page's blocks as a new version you can undo.</T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {!supported || (items.length === 0 && query.data !== null) ? (
            <p className="text-sm text-muted-foreground">
              <T>No earlier versions are kept for this page.</T>
            </p>
          ) : query.data === null ? (
            <p
              role={query.error === null ? "status" : "alert"}
              className="text-sm text-muted-foreground"
            >
              {query.error ?? gt`Loading versions…`}
            </p>
          ) : (
            <div className="grid gap-4 sm:grid-cols-[14rem_minmax(0,1fr)]">
              <ul aria-label={gt`Versions`} className="flex max-h-[60vh] flex-col overflow-y-auto">
                {items.map((item) => (
                  <HistoryRow
                    key={item.entry.revision}
                    environmentId={environmentId}
                    item={item}
                    selected={item === selected}
                    onSelect={() => setPicked(item.entry.revision)}
                  />
                ))}
              </ul>
              <div className="max-h-[60vh] min-w-0 overflow-y-auto">
                {selected === undefined ? null : (
                  <SpacePageHistoryPane
                    key={selected.entry.revision}
                    target={target}
                    revision={selected.entry.revision}
                    current={selected.current}
                    restorable={selected.restorable}
                    onRestored={onClose}
                  />
                )}
              </div>
            </div>
          )}
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}
