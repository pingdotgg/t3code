import { Tabs } from "@base-ui/react/tabs";
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, SwarmControl, SwarmDetails } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { ChevronDownIcon, GitBranchIcon, TriangleAlertIcon } from "lucide-react";
import { useState } from "react";

import { isElectron } from "~/env";
import { workspaceAreaProps } from "~/lib/workspaceFocus";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Popover, PopoverTrigger, PopoverPopup } from "../ui/popover";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SidebarInset } from "../ui/sidebar";
import { SwarmBoard } from "./SwarmBoard";
import { SwarmOverview } from "./SwarmOverview";
import { useSwarmMessages } from "./useSwarmMessages";

export function SwarmPage({
  environmentId,
  swarmId,
}: {
  environmentId: EnvironmentId | null;
  swarmId: string;
}) {
  const query = useEnvironmentQuery(
    environmentId ? serverEnvironment.swarmDetails({ environmentId, input: { swarmId } }) : null,
  );
  return (
    <SidebarInset
      {...workspaceAreaProps("swarm", 1)}
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      {query.error && (
        <div role="alert" className="p-4 text-sm text-destructive-foreground">
          {query.error}{" "}
          <Button size="sm" variant="ghost" onClick={query.refresh}>
            <T>Retry</T>
          </Button>
        </div>
      )}
      {environmentId && query.data ? (
        <Workspace environmentId={environmentId} details={query.data} refresh={query.refresh} />
      ) : (
        !query.error && (
          <WorkspacePageHeader electron={isElectron}>
            <T>Loading swarm</T>
          </WorkspacePageHeader>
        )
      )}
    </SidebarInset>
  );
}

function Watchdog({
  seconds,
  disabled,
  configure,
}: {
  seconds: number;
  disabled: boolean;
  configure: (seconds: number) => void;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const change = (value: number) => {
    setOpen(false);
    configure(value);
  };
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger disabled={disabled} render={<Button size="sm" variant="ghost" />}>
        {seconds ? gt`Watchdog ${{ seconds }}s` : gt`Watchdog Off`} <ChevronDownIcon aria-hidden />
      </PopoverTrigger>
      <PopoverPopup align="end" width="sm" padding="compact">
        <form
          className="grid gap-3 text-sm"
          onSubmit={(event) => {
            event.preventDefault();
            change(Number(new FormData(event.currentTarget).get("seconds")));
          }}
        >
          <label className="grid gap-1.5">
            <T>Stall timeout in seconds</T>
            <Input
              nativeInput
              name="seconds"
              type="number"
              defaultValue={seconds}
              min="0"
              step="1"
              required
            />
          </label>
          <div className="flex justify-between">
            <Button size="sm" variant="ghost" onClick={() => change(0)}>
              <T>Off</T>
            </Button>
            <Button size="sm" variant="outline" type="submit">
              <T>Save</T>
            </Button>
          </div>
        </form>
      </PopoverPopup>
    </Popover>
  );
}

function StrandedWork({
  result,
  busy,
  canSettle,
  force,
  cancel,
}: {
  result: SwarmDetails;
  busy: boolean;
  canSettle: boolean;
  force: () => void;
  cancel: () => void;
}) {
  const gt = useGT();
  return (
    <section
      role="alert"
      className="max-h-[45%] shrink-0 overflow-auto bg-warning-surface px-5 py-3"
    >
      <div className="flex items-start gap-2">
        <TriangleAlertIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-warning-foreground" />
        <p>{result.notice}</p>
      </div>
      <ul className="my-2 grid gap-1 ps-6">
        {result.stranded?.map((p) => (
          <li
            className="grid grid-cols-[minmax(6rem,1fr)_2fr_2fr] gap-3 wrap-anywhere"
            key={p.name}
          >
            <strong className="font-medium">{p.name}</strong>
            <span>{p.branch ?? p.worktreePath ?? gt`Inherit`}</span>
            <span>
              {[p.dirty && gt`Dirty`, p.unmerged && gt`Unmerged`, p.working && gt`Working`]
                .filter(Boolean)
                .join(", ")}
            </span>
          </li>
        ))}
      </ul>
      <div className="flex gap-2 ps-6">
        <Button
          size="sm"
          variant="destructive-outline"
          disabled={busy || !canSettle}
          onClick={force}
        >
          <T>Force settle</T>
        </Button>
        <Button size="sm" variant="ghost" disabled={busy} onClick={cancel}>
          <T>Cancel</T>
        </Button>
      </div>
    </section>
  );
}

const tabClass =
  "h-full cursor-pointer border-b-2 border-transparent px-3 font-medium hover:bg-accent data-active:border-info-foreground";

function Workspace({
  environmentId,
  details,
  refresh,
}: {
  environmentId: EnvironmentId;
  details: SwarmDetails;
  refresh: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const history = useSwarmMessages(environmentId, details);
  const { swarm } = details;
  const { swarmId } = swarm;
  const active = swarm.status === "active";
  const control = useAtomCommand(serverEnvironment.swarmControl);
  const permitted = useAtomValue(serverEnvironment.swarmControl.permissionAtom(environmentId));
  const canSettle = useAtomValue(
    serverEnvironment.swarmControl.permissionAtom(environmentId, { action: "settle", swarmId }),
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [warning, setWarning] = useState<SwarmDetails | null>(null);
  const run = async (options: Omit<typeof SwarmControl.Type, "swarmId">) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    const result = await control({ environmentId, input: { ...options, swarmId } });
    setBusy(false);
    if (result._tag === "Failure") {
      setError(formatEnvironmentQueryError(result.cause, m));
      return;
    }
    setWarning(result.value.stranded?.length ? result.value : null);
    refresh();
  };
  return (
    <Tabs.Root defaultValue="board" className="flex min-h-0 flex-1 flex-col text-sm">
      <WorkspacePageHeader electron={isElectron} className="border-b">
        <div className="flex min-w-0 flex-1 items-center gap-3 overflow-x-auto">
          <SharedTooltipTrigger
            label={swarm.title}
            render={<h1 className="min-w-16 truncate font-medium" />}
          >
            {swarm.title}
          </SharedTooltipTrigger>
          <SharedTooltipTrigger
            label={swarm.baseBranch}
            render={<span className="flex min-w-14 items-center gap-1.5" />}
          >
            <GitBranchIcon aria-hidden className="size-3.5 shrink-0 text-icon-muted" />
            <span className="truncate">{swarm.baseBranch}</span>
          </SharedTooltipTrigger>
        </div>
        <Tabs.List aria-label={gt`Swarm`} className="flex h-full shrink-0 items-center">
          <Tabs.Tab value="board" className={tabClass}>
            <T>Board</T>
          </Tabs.Tab>
          <Tabs.Tab value="overview" className={tabClass}>
            <T>Overview</T>
          </Tabs.Tab>
        </Tabs.List>
        <div className="flex shrink-0 items-center gap-2">
          {active ? (
            <>
              <Watchdog
                seconds={swarm.stallTimeoutSeconds}
                disabled={busy || !permitted || !!warning}
                configure={(stallTimeoutSeconds) =>
                  void run({ action: "configure", stallTimeoutSeconds })
                }
              />
              <Button
                size="sm"
                variant="outline"
                disabled={!canSettle || busy || !!warning}
                onClick={() => void run({ action: "settle" })}
              >
                <T>Settle</T>
              </Button>
            </>
          ) : (
            <span>
              <T>Settled</T>
            </span>
          )}
        </div>
      </WorkspacePageHeader>
      {error && (
        <div role="alert" className="px-5 py-2 text-destructive-foreground">
          {error}
        </div>
      )}
      {active && warning && (
        <StrandedWork
          result={warning}
          busy={busy}
          canSettle={canSettle}
          force={() => void run({ action: "settle", force: true })}
          cancel={() => setWarning(null)}
        />
      )}
      {history.failure && (
        <div role="alert" className="px-5 py-2 text-destructive-foreground">
          {history.failure.error}{" "}
          <Button variant="ghost" size="sm" onClick={history.failure.refresh}>
            <T>Retry</T>
          </Button>
        </div>
      )}
      <Tabs.Panel
        value="board"
        keepMounted
        className="flex min-h-0 flex-1 flex-col data-hidden:hidden"
      >
        <SwarmBoard
          details={details}
          environmentId={environmentId}
          history={history}
          refresh={refresh}
        />
      </Tabs.Panel>
      <Tabs.Panel value="overview" className="flex min-h-0 flex-1 flex-col">
        <SwarmOverview
          details={details}
          environmentId={environmentId}
          history={history}
          kill={active && permitted ? (name) => void run({ action: "kill", name }) : null}
          disabled={busy || !!warning}
        />
      </Tabs.Panel>
    </Tabs.Root>
  );
}
