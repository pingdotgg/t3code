import { useAtomValue } from "@effect/atom-react";
import { managedUpdatesDenial } from "@l3tools/client-runtime/contract-labels";
import { resolveServerUpdateOffer } from "@l3tools/client-runtime/state/server";
import type { EnvironmentId } from "@l3tools/contracts";
import { Atom } from "effect/reactivity";
import { T, useGT } from "gt-react";
import { CircleArrowUpIcon } from "lucide-react";
import { type ReactNode, useRef, useState } from "react";
import { environmentAtomList, environmentIdsKey } from "~/state/environmentAtomList";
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
import { getDesktopUpdateReleaseHistoryUrl } from "./desktopUpdate.logic";
import { openDesktopUpdateReleaseNotes } from "./desktopUpdate.toast";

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

type Candidates = ReturnType<typeof useServerUpdateCandidates>;

type UpdateRow = { readonly id: string; readonly label: string } & (
  | { readonly kind: "server"; readonly candidate: Candidates[number] }
  | {
      readonly kind: "provider" | "desktop";
      readonly version: string;
      readonly update: () => Promise<boolean>;
    }
  | { readonly kind: "unavailable" | "manual-desktop" }
);

export type { UpdateRow };

export function serverUpdateRows(candidates: Candidates): UpdateRow[] {
  return candidates.map((candidate) => ({
    id: `server:${candidate.environment.environmentId}`,
    label: candidate.environment.label,
    kind: "server",
    candidate,
  }));
}

function canUpdate(row: UpdateRow) {
  return (
    row.kind === "provider" ||
    row.kind === "desktop" ||
    (row.kind === "server" && row.candidate.offer.kind === "available")
  );
}

type UpdateOutcome = "running" | "updated" | "failed";

function UpdateProgressRow({
  row,
  outcome,
  onRetry,
}: {
  readonly row: UpdateRow;
  readonly outcome: UpdateOutcome | undefined;
  readonly onRetry: (() => void) | undefined;
}) {
  const gt = useGT();
  const candidate = row.kind === "server" ? row.candidate : null;
  const offer = candidate?.offer;
  const state = useAtomValue(
    serverEnvironment.updateStateAtom(candidate?.environment.environmentId ?? null),
  );
  const version = row.kind === "desktop" || row.kind === "provider" ? row.version : offer?.version;
  const releaseUrl = getDesktopUpdateReleaseHistoryUrl();
  let detail: ReactNode;
  if (outcome === "running") {
    detail = state.status === "running" ? <ServerUpdateProgress state={state} /> : gt`Updating…`;
  } else if (outcome === "updated") {
    detail = gt`Updated to ${{ version }}.`;
  } else if (outcome === "failed") {
    detail = state.status === "failed" ? <ServerUpdateProgress state={state} /> : gt`Update failed`;
  } else if (row.kind === "unavailable") {
    detail = gt`Unavailable`;
  } else if (row.kind === "manual-desktop") {
    detail = (
      <a
        href={releaseUrl}
        className="underline underline-offset-2"
        onClick={(event) => {
          event.preventDefault();
          void openDesktopUpdateReleaseNotes(window.desktopBridge, releaseUrl);
        }}
      >
        {gt`Update manually`}
      </a>
    );
  } else if (offer?.kind === "manual") {
    detail = offer.reason ?? gt`Update manually`;
  } else if (offer?.kind === "no-permission") {
    detail = gt`This connection does not have permission to manage the environment.`;
  } else {
    detail = gt`Ready to update to ${{ version }}`;
  }

  return (
    <li className="flex min-w-0 items-start justify-between gap-3 py-2 text-sm">
      <span className="min-w-0 break-words">{row.label}</span>
      <div className="flex items-center gap-2 text-right text-muted-foreground">
        <span>{detail}</span>
        {outcome === "failed" ? (
          <Button size="xs" variant="outline" disabled={!onRetry} onClick={onRetry}>
            {gt({ context: "verb, retries the server update" })`Retry`}
          </Button>
        ) : null}
      </div>
    </li>
  );
}

export function UpdateEverythingDialog({
  rows,
  open,
  onOpenChange,
  trigger,
}: {
  readonly rows: readonly UpdateRow[];
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly trigger?: ReactNode;
}) {
  const gt = useGT();
  const updateServer = useServerUpdate();
  const [batch, setBatch] = useState<readonly UpdateRow[] | null>(null);
  const [running, setRunning] = useState(false);
  const runningRef = useRef(false);
  const [outcomes, setOutcomes] = useState<ReadonlyMap<string, UpdateOutcome>>(new Map());
  const [wasOpen, setWasOpen] = useState(open);
  if (wasOpen !== open) {
    setWasOpen(open);
    if (open && !running) {
      setBatch(null);
      setOutcomes(new Map());
    }
  }
  const visibleRows = batch ?? rows;
  const restartsDesktop = visibleRows.some((row) => row.kind === "desktop");
  const restartsServers = visibleRows.some((row) => row.kind === "server" && canUpdate(row));
  const actionable = visibleRows.filter(
    (row) => canUpdate(row) && outcomes.get(row.id) !== "updated",
  );

  async function run(selected: readonly UpdateRow[]) {
    if (runningRef.current || selected.length === 0) return;
    runningRef.current = true;
    setRunning(true);
    setBatch(visibleRows);
    const finished = new Map(outcomes);
    async function update(row: UpdateRow): Promise<boolean | undefined> {
      if (row.kind === "server" && row.candidate.offer.kind === "available") {
        const { environment, offer } = row.candidate;
        return updateServer(environment, offer.version);
      }
      if (row.kind === "desktop" || row.kind === "provider") return row.update();
      return false;
    }
    async function runRow(row: UpdateRow) {
      setOutcomes((previous) => new Map(previous).set(row.id, "running"));
      const succeeded = await update(row).catch(() => false);
      const outcome = succeeded ? "updated" : "failed";
      finished.set(row.id, outcome);
      setOutcomes((previous) => new Map(previous).set(row.id, outcome));
    }

    await Promise.all(selected.filter((row) => row.kind === "provider").map(runRow));
    await Promise.all(selected.filter((row) => row.kind === "server").map(runRow));
    // Keep the dialog available for retries before the desktop app quits.
    const desktop = selected.find((row) => row.kind === "desktop");
    if (
      desktop &&
      actionable.every((row) => row.kind === "desktop" || finished.get(row.id) === "updated")
    ) {
      await runRow(desktop);
    }
    runningRef.current = false;
    setRunning(false);
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!running) onOpenChange(nextOpen);
      }}
    >
      {trigger}
      <DialogPopup showCloseButton={!running}>
        <DialogHeader>
          <DialogTitle>
            <T>Update everything</T>
          </DialogTitle>
          <DialogDescription>
            {restartsDesktop && restartsServers ? (
              gt`The app and selected servers will restart. Running threads may be interrupted.`
            ) : restartsDesktop ? (
              gt`The app will restart. Running threads may be interrupted.`
            ) : restartsServers ? (
              <T>The servers will restart and reconnect. Running threads may be interrupted.</T>
            ) : (
              gt`Running threads may be interrupted.`
            )}
          </DialogDescription>
        </DialogHeader>
        <ul className="max-h-64 divide-y overflow-y-auto px-4">
          {visibleRows.map((row) => (
            <UpdateProgressRow
              key={row.id}
              row={row}
              outcome={outcomes.get(row.id)}
              onRetry={
                running || (row.kind === "desktop" && actionable.length > 1)
                  ? undefined
                  : () => void run([row])
              }
            />
          ))}
        </ul>
        <DialogFooter>
          <DialogClose render={<Button variant="outline" size="sm" disabled={running} />}>
            {gt({ context: "button, closes the dialog" })`Close`}
          </DialogClose>
          <Button
            size="sm"
            disabled={running || actionable.length === 0}
            onClick={() => void run(actionable)}
          >
            {gt`Update all`}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

export function ServerUpdatesDialog({
  candidates,
  label,
  onOpenChange,
}: {
  readonly candidates: Candidates;
  readonly label: string;
  readonly onOpenChange?: (open: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  if (!open && candidates.length === 0) return null;
  return (
    <UpdateEverythingDialog
      rows={serverUpdateRows(candidates)}
      open={open}
      onOpenChange={(nextOpen) => {
        setOpen(nextOpen);
        onOpenChange?.(nextOpen);
      }}
      trigger={
        <DialogTrigger render={<Button variant="ghost-muted" size="xs" />}>
          <CircleArrowUpIcon />
          {label}
        </DialogTrigger>
      }
    />
  );
}
