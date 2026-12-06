import { useAtomValue } from "@effect/atom-react";
import { managedUpdatesDenial } from "@l3tools/client-runtime/contract-labels";
import { resolveServerUpdateOffer } from "@l3tools/client-runtime/state/server";
import type { EnvironmentId } from "@l3tools/contracts";
import { Atom } from "effect/reactivity";
import { T, useGT } from "gt-react";
import { CircleArrowUpIcon } from "lucide-react";
import { useRef, useState } from "react";
import { environmentAtomList, environmentIdsKey } from "~/state/environmentAtomList";
import { useConnectedEnvironmentIds } from "~/state/environments";
import { environmentPresentations } from "~/state/presentation";
import { serverEnvironment } from "~/state/server";
import { ServerUpdateProgress, useServerUpdate } from "./ServerUpdateAction";
import { Button } from "./ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPopup,
  DialogTitle,
  DialogTrigger,
} from "./ui/dialog";
import { SidebarMenuItem } from "./ui/sidebar";

const serverUpdateCandidateAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const environment = get(environmentPresentations.presentationAtom(environmentId));
    if (
      environment?.connection.phase !== "connected" ||
      managedUpdatesDenial(environment.serverConfig?.managedPolicy) !== undefined
    )
      return null;
    const offer = resolveServerUpdateOffer(
      get(serverEnvironment.updateStatusAtom(environmentId)),
      environment.serverConfig?.environment.serverVersion,
      get(serverEnvironment.updateServer.permissionAtom(environmentId)),
    );
    if (offer.kind !== "available" && offer.kind !== "no-permission" && offer.kind !== "manual")
      return null;
    return { environment: { environmentId, label: environment.entry.target.label }, offer };
  }),
);

const serverUpdateCandidates = environmentAtomList(
  "web:server-update-candidates",
  serverUpdateCandidateAtom,
);

export function useServerUpdateCandidates(environmentIds: readonly EnvironmentId[]) {
  return useAtomValue(serverUpdateCandidates(environmentIdsKey(environmentIds))).filter(
    (candidate) => candidate !== null,
  );
}

export function SidebarServerUpdates() {
  const gt = useGT();
  const candidates = useServerUpdateCandidates(useConnectedEnvironmentIds());
  return (
    <SidebarMenuItem className="ml-auto shrink-0 empty:hidden">
      <ServerUpdatesDialog candidates={candidates} label={gt`Server updates`} iconOnly />
    </SidebarMenuItem>
  );
}

type Candidates = ReturnType<typeof useServerUpdateCandidates>;

function UpdateProgressRow({
  candidate,
  outcome,
  pending,
}: {
  readonly candidate: Candidates[number];
  readonly outcome: boolean | undefined;
  readonly pending: boolean;
}) {
  const gt = useGT();
  const { environment, offer } = candidate;
  const state = useAtomValue(serverEnvironment.updateStateAtom(environment.environmentId));
  return (
    <li className="flex min-w-0 items-start justify-between gap-3 py-2 text-sm">
      <span className="min-w-0 break-words">{environment.label}</span>
      <span className="text-right text-muted-foreground">
        {pending && state.status === "running" ? (
          <ServerUpdateProgress state={state} />
        ) : outcome === true ? (
          gt`Updated to ${{ version: offer.version }}.`
        ) : outcome === false && state.status === "failed" ? (
          <ServerUpdateProgress state={state} />
        ) : outcome === false ? (
          gt`Could not update server`
        ) : offer.kind === "manual" ? (
          (offer.reason ?? gt`Update manually`)
        ) : offer.kind === "no-permission" ? (
          gt`This connection does not have permission to manage the environment.`
        ) : (
          gt`Ready to update to ${{ version: offer.version }}`
        )}
      </span>
    </li>
  );
}

export function ServerUpdatesDialog({
  candidates,
  label,
  iconOnly = false,
  onOpenChange,
}: {
  readonly candidates: Candidates;
  readonly label: string;
  readonly iconOnly?: boolean;
  readonly onOpenChange?: (open: boolean) => void;
}) {
  const gt = useGT();
  const update = useServerUpdate();
  const [open, setOpen] = useState(false);
  const [batch, setBatch] = useState<Candidates | null>(null);
  const [running, setRunning] = useState(false);
  const runningRef = useRef(false);
  const [outcomes, setOutcomes] = useState<ReadonlyMap<EnvironmentId, boolean>>(new Map());
  const actionable = candidates.filter(
    ({ environment, offer }) =>
      offer.kind === "available" && !outcomes.has(environment.environmentId),
  );

  async function updateAll() {
    if (runningRef.current || actionable.length === 0) return;
    runningRef.current = true;
    setRunning(true);
    setBatch(candidates);
    await Promise.all(
      actionable.map(async ({ environment, offer }) => {
        const succeeded = await update(environment, offer.version).catch(() => false);
        setOutcomes((previous) =>
          new Map(previous).set(environment.environmentId, succeeded === true),
        );
      }),
    );
    runningRef.current = false;
    setRunning(false);
  }

  if (!open && candidates.length === 0) return null;
  return (
    <Dialog
      open={open}
      onOpenChange={(open) => {
        setOpen(open);
        onOpenChange?.(open);
        if (open && !runningRef.current) {
          setBatch(null);
          setOutcomes(new Map());
        }
      }}
    >
      <DialogTrigger
        render={
          <Button
            variant="ghost-muted"
            size={iconOnly ? "icon-xs" : "xs"}
            aria-label={label}
            title={iconOnly ? label : undefined}
          />
        }
      >
        <CircleArrowUpIcon />
        {iconOnly ? null : label}
      </DialogTrigger>
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>
            <T>Update everything</T>
          </DialogTitle>
          <DialogDescription>
            <T>The servers will restart and reconnect. Running threads may be interrupted.</T>
          </DialogDescription>
        </DialogHeader>
        <ul className="max-h-64 divide-y overflow-y-auto px-4">
          {(batch ?? candidates).map((candidate) => {
            const id = candidate.environment.environmentId;
            return (
              <UpdateProgressRow
                key={id}
                candidate={candidate}
                outcome={outcomes.get(id)}
                pending={running}
              />
            );
          })}
        </ul>
        <DialogFooter>
          <DialogClose render={<Button variant="outline" size="sm" />}>
            {gt({ context: "button, closes the dialog" })`Close`}
          </DialogClose>
          <Button
            size="sm"
            disabled={running || actionable.length === 0}
            onClick={() => void updateAll()}
          >
            {gt`Update all`}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
