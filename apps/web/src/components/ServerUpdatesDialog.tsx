import { useAtomValue } from "@effect/atom-react";
import { managedUpdatesDenial } from "@l3tools/client-runtime/contract-labels";
import {
  resolveServerUpdateOffer,
  serverUpdateStateAtom,
} from "@l3tools/client-runtime/state/server";
import type { EnvironmentId } from "@l3tools/contracts";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { T, useGT } from "gt-react";
import { CircleArrowUpIcon } from "lucide-react";
import { type ReactNode, useRef, useState } from "react";
import { isDesktopLocalConnectionTarget } from "~/connection/desktopLocal";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentAtomList, environmentIdsKey } from "~/state/environmentAtomList";
import { environmentPresentations } from "~/state/presentation";
import { localEnvironmentIdAtom } from "~/state/primaryEnvironment";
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
    if (offer.kind === "available") {
      const update = get(serverEnvironment.updateStateAtom(environmentId));
      if (
        update.status === "failed" &&
        update.offerChanged &&
        update.targetVersion === offer.version
      )
        return null;
    }
    const { target } = environment.entry;
    const capabilities = environment.serverConfig?.environment.capabilities;
    const desktopOwned =
      isDesktopLocalConnectionTarget(target) ||
      ((capabilities?.serverSelfUpdate === "desktop-managed" ||
        capabilities?.desktopAppUpdate === true) &&
        (target._tag === "PrimaryConnectionTarget" ||
          get(localEnvironmentIdAtom) === environmentId));
    return { environment: { environmentId, label: target.label }, offer, desktopOwned };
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

function restartsLocalDesktop(row: UpdateRow): boolean {
  return row.kind === "desktop" || (row.kind === "server" && row.candidate.desktopOwned);
}

type UpdateOutcome = "running" | "updated" | "failed" | "offer-changed" | "up-to-date" | "skipped";
type UpdateRowOutcome = UpdateOutcome | "reconfirm";

function isPending(row: UpdateRow, outcome: UpdateRowOutcome | undefined) {
  return (
    canUpdate(row) && outcome !== "updated" && outcome !== "up-to-date" && outcome !== "skipped"
  );
}

function canRunUpdate(row: UpdateRow, pending: readonly UpdateRow[]) {
  if (row.kind === "desktop") return pending.every((other) => other.kind === "desktop");
  return (
    !restartsLocalDesktop(row) ||
    !pending.some((other) => other.kind === "server" && !restartsLocalDesktop(other))
  );
}

function UpdateProgressRow({
  row,
  outcome,
  onRetry,
}: {
  readonly row: UpdateRow;
  readonly outcome: UpdateRowOutcome | undefined;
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
  } else if (outcome === "up-to-date") {
    detail = gt`You are up to date.`;
  } else if (outcome === "failed" || outcome === "offer-changed") {
    detail = state.status === "failed" ? <ServerUpdateProgress state={state} /> : gt`Update failed`;
  } else if (outcome === "skipped" || row.kind === "unavailable") {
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
        {outcome === "failed" || outcome === "offer-changed" || outcome === "reconfirm" ? (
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
  // A desktop offer that arrives during a batch still needs confirmation.
  const lateDesktopRows =
    batch && !running
      ? rows.filter(
          (row) =>
            canUpdate(row) &&
            restartsLocalDesktop(row) &&
            !batch.some((saved) => saved.id === row.id && canUpdate(saved)),
        )
      : [];
  const visibleRows = batch
    ? [
        ...batch.filter((row) => !lateDesktopRows.some((late) => late.id === row.id)),
        ...lateDesktopRows,
      ]
    : rows;
  const progressRows = visibleRows.map((row) => {
    const outcome: UpdateRowOutcome | undefined = outcomes.get(row.id);
    if (outcome === "offer-changed" && row.kind === "server") {
      const current = rows.find((candidate) => candidate.id === row.id);
      if (
        current?.kind === "server" &&
        current.candidate.offer.kind === "available" &&
        current.candidate.offer.version !== row.candidate.offer.version
      ) {
        return { row: current, outcome: "reconfirm" as const };
      }
    }
    return { row, outcome };
  });
  const restartsDesktop = progressRows.some(({ row }) => restartsLocalDesktop(row));
  const restartsServers = progressRows.some(
    ({ row }) => row.kind === "server" && !restartsLocalDesktop(row) && canUpdate(row),
  );
  const pendingRows = progressRows.filter(({ row, outcome }) => isPending(row, outcome));
  const pending = pendingRows.map(({ row }) => row);
  const actionable = pendingRows
    .filter(({ outcome }) => outcome !== "offer-changed")
    .map(({ row }) => row);

  async function run(selected: readonly UpdateRow[]) {
    if (runningRef.current || selected.length === 0) return;
    runningRef.current = true;
    setRunning(true);
    setBatch(
      visibleRows.map((row) => selected.find((candidate) => candidate.id === row.id) ?? row),
    );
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
      let outcome: UpdateOutcome = succeeded ? "updated" : "failed";
      if (!succeeded && row.kind === "server") {
        const { environmentId } = row.candidate.environment;
        // A config update can hide the failure once the server version changes.
        const state = appAtomRegistry.get(serverUpdateStateAtom(environmentId));
        if (
          state.status === "failed" &&
          state.offerChanged &&
          state.targetVersion === row.candidate.offer.version
        ) {
          outcome = "offer-changed";
          const query = serverEnvironment.refreshUpdateStatus(appAtomRegistry, environmentId);
          const status = await Effect.runPromise(
            AtomRegistry.getResult(appAtomRegistry, query, { suspendOnWaiting: true }),
          ).catch(() => undefined);
          if (status !== undefined) {
            const offer = resolveServerUpdateOffer(AsyncResult.success(status), undefined, true);
            if (offer.kind === "up-to-date") outcome = "up-to-date";
            if (offer.kind === "no-release" || offer.kind === "manual") outcome = "skipped";
          }
        }
      }
      finished.set(row.id, outcome);
      setOutcomes((previous) => new Map(previous).set(row.id, outcome));
    }

    await Promise.all(selected.filter((row) => row.kind === "provider").map(runRow));
    await Promise.all(
      selected.filter((row) => row.kind === "server" && !restartsLocalDesktop(row)).map(runRow),
    );
    // Keep the dialog available for retries before the desktop app quits.
    const remaining = () => visibleRows.filter((row) => isPending(row, finished.get(row.id)));
    const beforeRestart = remaining();
    for (const row of selected) {
      if (row.kind === "server" && restartsLocalDesktop(row) && canRunUpdate(row, beforeRestart))
        await runRow(row);
    }
    const desktop = selected.find((row) => row.kind === "desktop");
    if (desktop && canRunUpdate(desktop, remaining())) await runRow(desktop);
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
          {progressRows.map(({ row, outcome }) => (
            <UpdateProgressRow
              key={row.id}
              row={row}
              outcome={outcome}
              onRetry={
                running || outcome === "offer-changed" || !canRunUpdate(row, pending)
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
            disabled={running || !actionable.some((row) => canRunUpdate(row, pending))}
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
