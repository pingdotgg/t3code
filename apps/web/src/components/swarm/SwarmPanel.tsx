import { useAtomValue } from "@effect/atom-react";
import { currentSwarm } from "@t3tools/client-runtime/state/swarms";
import { SWARM_COORDINATOR } from "@t3tools/client-runtime/swarm";
import type { ScopedThreadRef, SwarmControl, SwarmDetails, SwarmSummary } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import {
  CheckIcon,
  ChevronDownIcon,
  CircleIcon,
  EllipsisIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { useId, useState } from "react";

import { cn } from "~/lib/utils";
import { useQuietThreadShell } from "~/state/entities";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { useCoordinatedSwarms } from "~/state/swarms";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
  MenuTrigger,
} from "../ui/menu";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { SwarmAgents } from "./SwarmAgents";
import { SwarmComposer } from "./SwarmComposer";
import { SwarmMap } from "./SwarmMap";
import { SwarmMessages } from "./SwarmMessages";
import { useSwarmMessages } from "./useSwarmMessages";

type PanelTab = "agents" | "messages" | "map";

export function SwarmPanel({ threadRef }: { threadRef: ScopedThreadRef }) {
  const swarms = useCoordinatedSwarms(threadRef);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const summary = swarms.find((swarm) => swarm.swarmId === selectedId) ?? currentSwarm(swarms);
  const query = useEnvironmentQuery(
    summary === null
      ? null
      : serverEnvironment.swarmDetails({
          environmentId: threadRef.environmentId,
          input: { swarmId: summary.swarmId },
        }),
  );
  if (summary === null) {
    return (
      <p className="p-3 text-sm text-secondary-label">
        <T>Ask this thread's agent to start a swarm.</T>
      </p>
    );
  }
  if (!query.data) {
    return query.error ? (
      <div role="alert" className="p-3 text-sm text-destructive-foreground">
        {query.error}{" "}
        <Button size="xs" variant="ghost" onClick={query.refresh}>
          <T>Retry</T>
        </Button>
      </div>
    ) : null;
  }
  return (
    <SwarmView
      key={summary.swarmId}
      threadRef={threadRef}
      details={query.data}
      swarms={swarms}
      onSelect={setSelectedId}
      refresh={query.refresh}
    />
  );
}

function Title({
  swarm,
  swarms,
  onSelect,
}: {
  swarm: SwarmDetails["swarm"];
  swarms: ReadonlyArray<SwarmSummary>;
  onSelect: (swarmId: string) => void;
}) {
  const gt = useGT();
  if (swarms.length < 2) {
    return <h2 className="min-w-0 flex-1 truncate text-xs font-medium">{swarm.title}</h2>;
  }
  return (
    <div className="flex min-w-0 flex-1">
      <Menu>
        <MenuTrigger render={<Button size="xs" variant="ghost" />}>
          <span className="truncate">{swarm.title}</span>
          <ChevronDownIcon aria-hidden />
        </MenuTrigger>
        <MenuPopup align="start">
          <MenuRadioGroup value={swarm.swarmId} onValueChange={onSelect}>
            {swarms.map((candidate) => (
              <MenuRadioItem key={candidate.swarmId} value={candidate.swarmId} closeOnClick>
                {candidate.status === "active"
                  ? candidate.title
                  : gt`${{ title: candidate.title }} (ended)`}
              </MenuRadioItem>
            ))}
          </MenuRadioGroup>
        </MenuPopup>
      </Menu>
    </div>
  );
}

function Goal({ goal }: { goal: NonNullable<SwarmDetails["swarm"]["goal"]> }) {
  const gt = useGT();
  const listId = useId();
  const [expanded, setExpanded] = useState(false);
  const items = goal.checklist ?? [];
  const done = items.filter((item) => item.done).length;
  return (
    <div className="shrink-0 bg-foreground/4">
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={listId}
        className="flex w-full cursor-pointer items-start gap-2 px-3 py-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
        onClick={() => setExpanded(!expanded)}
      >
        <span className="min-w-0 flex-1">
          {goal.summary ? (
            <span className={cn("block leading-5 wrap-anywhere", !expanded && "line-clamp-2")}>
              {goal.summary}
            </span>
          ) : null}
          {items.length > 0 ? (
            <span className={cn("flex items-center gap-2 text-xs", goal.summary && "mt-1.5")}>
              <span
                aria-hidden
                className="h-1.5 w-32 overflow-hidden rounded-full bg-foreground/12"
              >
                <span
                  className="block h-full bg-success"
                  style={{ width: `${(done / items.length) * 100}%` }}
                />
              </span>
              <span className="tabular-nums">
                {gt`${{ done }} of ${{ total: items.length }} done`}
              </span>
            </span>
          ) : null}
        </span>
        <ChevronDownIcon
          aria-hidden
          className={cn("mt-0.5 size-4 shrink-0 text-icon-muted", expanded && "rotate-180")}
        />
      </button>
      <ul id={listId} hidden={!expanded} className="max-h-64 overflow-y-auto px-3 pb-2.5">
        {Array.from(items.entries(), ([index, item]) => (
          <li key={index} className="flex items-start gap-2 py-1 leading-5">
            {item.done ? (
              <CheckIcon
                aria-label={gt`Done`}
                className="mt-0.5 size-4 shrink-0 text-success-foreground"
              />
            ) : (
              <CircleIcon
                aria-label={gt`Not done yet`}
                className="mt-0.5 size-4 shrink-0 text-icon-muted"
              />
            )}
            <span className="min-w-0 wrap-anywhere">{item.text}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

const QUIET_MINUTES = [5, 10, 30, 60];

function UnfinishedWork({
  stranded,
  busy,
  end,
  cancel,
}: {
  stranded: NonNullable<SwarmDetails["stranded"]>;
  busy: boolean;
  end: () => void;
  cancel: () => void;
}) {
  const gt = useGT();
  return (
    <section role="alert" className="max-h-1/2 shrink-0 overflow-y-auto bg-warning-surface p-3">
      <div className="flex items-start gap-2">
        <TriangleAlertIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-warning-foreground" />
        <div className="min-w-0 flex-1">
          <p>
            <T>
              Ending now stops the agents that are still working and deletes changes they have not
              committed. Their branches stay.
            </T>
          </p>
          <ul className="my-2">
            {stranded.map((agent) => (
              <li key={agent.name} className="flex gap-2 wrap-anywhere">
                <span className="shrink-0 font-medium">{agent.name}</span>
                <span>
                  {[
                    agent.working && gt`still working`,
                    agent.dirty && gt`uncommitted changes`,
                    agent.unmerged && gt`branch not merged`,
                  ]
                    .filter(Boolean)
                    .join(", ")}
                </span>
              </li>
            ))}
          </ul>
          <div className="flex gap-2">
            <Button size="xs" variant="destructive-outline" disabled={busy} onClick={end}>
              <T>End anyway</T>
            </Button>
            <Button size="xs" variant="ghost" disabled={busy} onClick={cancel}>
              <T>Keep it running</T>
            </Button>
          </div>
        </div>
      </div>
    </section>
  );
}

function SwarmView({
  threadRef,
  details,
  swarms,
  onSelect,
  refresh,
}: {
  threadRef: ScopedThreadRef;
  details: SwarmDetails;
  swarms: ReadonlyArray<SwarmSummary>;
  onSelect: (swarmId: string) => void;
  refresh: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId } = threadRef;
  const { swarm, peers } = details;
  const { swarmId, goal } = swarm;
  const active = swarm.status === "active";
  const history = useSwarmMessages(environmentId, details);
  const [tab, setTab] = useState<PanelTab>("agents");
  const [highlighted, setHighlighted] = useState<string | null>(null);
  const control = useAtomCommand(serverEnvironment.swarmControl, { reportFailure: false });
  const permitted = useAtomValue(serverEnvironment.swarmControl.permissionAtom(environmentId));
  const canEnd = useAtomValue(
    serverEnvironment.swarmControl.permissionAtom(environmentId, { action: "settle", swarmId }),
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [stranded, setStranded] = useState<SwarmDetails["stranded"]>(undefined);
  const run = async (input: Omit<typeof SwarmControl.Type, "swarmId">) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    const result = await control({ environmentId, input: { ...input, swarmId } });
    setBusy(false);
    if (result._tag === "Failure") {
      setError(formatEnvironmentQueryError(result.cause, m));
      return;
    }
    setStranded(result.value.stranded?.length ? result.value.stranded : undefined);
    refresh();
  };
  const coordinating = useQuietThreadShell(threadRef)?.source.activityRunStatus != null;
  const working = [
    ...(coordinating ? [SWARM_COORDINATOR] : []),
    ...peers.filter((peer) => peer.state === "working").map((peer) => peer.name),
  ];
  const quietMinutes = swarm.stallTimeoutSeconds / 60;
  const tabs: ReadonlyArray<readonly [PanelTab, string, number | null]> = [
    ["agents", gt`Agents`, peers.length + 1],
    ["messages", gt`Messages`, details.latestSeq],
    ["map", gt({ context: "picture of which agents message each other" })`Map`, null],
  ];
  const failure = error ?? history.failure?.error ?? null;

  return (
    <div className="@container/swarm flex h-full min-h-0 flex-col text-sm">
      <header className="flex h-9 shrink-0 items-center gap-2 border-b border-border/60 pr-1.5 pl-3">
        <Title swarm={swarm} swarms={swarms} onSelect={onSelect} />
        <span
          className={cn(
            "shrink-0 text-xs tabular-nums",
            active && working.length > 0 ? "text-success-foreground" : "text-secondary-label",
          )}
        >
          {!active
            ? gt({ context: "swarm status" })`Ended`
            : working.length === 0
              ? gt`No one working`
              : gt`${{ count: working.length }} working`}
        </span>
        {active && (permitted || canEnd) ? (
          <Menu>
            <MenuTrigger
              render={
                <Button size="icon-xs" variant="ghost-muted" aria-label={gt`Swarm options`} />
              }
            >
              <EllipsisIcon aria-hidden />
            </MenuTrigger>
            <MenuPopup align="end">
              {permitted ? (
                <MenuSub>
                  <MenuSubTrigger>
                    <T>Alert when an agent goes silent</T>
                  </MenuSubTrigger>
                  <MenuSubPopup>
                    <MenuRadioGroup
                      value={String(quietMinutes)}
                      onValueChange={(value) =>
                        void run({
                          action: "configure",
                          stallTimeoutSeconds: Math.round(Number(value) * 60),
                        })
                      }
                    >
                      <MenuRadioItem value="0" closeOnClick>
                        <T>Never</T>
                      </MenuRadioItem>
                      {[...new Set([...QUIET_MINUTES, ...(quietMinutes > 0 ? [quietMinutes] : [])])]
                        .toSorted((left, right) => left - right)
                        .map((minutes) => (
                          <MenuRadioItem key={minutes} value={String(minutes)} closeOnClick>
                            {gt`After ${{ minutes: Math.round(minutes * 10) / 10 }} minutes`}
                          </MenuRadioItem>
                        ))}
                    </MenuRadioGroup>
                  </MenuSubPopup>
                </MenuSub>
              ) : null}
              {permitted && canEnd ? <MenuSeparator /> : null}
              {canEnd ? (
                <MenuItem disabled={busy} onClick={() => void run({ action: "settle" })}>
                  <T>End swarm</T>
                </MenuItem>
              ) : null}
            </MenuPopup>
          </Menu>
        ) : null}
      </header>
      {goal?.summary || goal?.checklist?.length ? <Goal goal={goal} /> : null}
      {failure === null ? null : (
        <div role="alert" className="shrink-0 px-3 py-2 text-destructive-foreground">
          {failure}{" "}
          {error === null && history.failure ? (
            <Button size="xs" variant="ghost" onClick={history.failure.refresh}>
              <T>Retry</T>
            </Button>
          ) : null}
        </div>
      )}
      {active && stranded ? (
        <UnfinishedWork
          stranded={stranded}
          busy={busy}
          end={() => void run({ action: "settle", force: true })}
          cancel={() => setStranded(undefined)}
        />
      ) : null}
      <nav aria-label={gt`Swarm views`} className="shrink-0 px-3 py-2 @min-[52rem]/swarm:hidden">
        <ToggleGroup
          value={[tab]}
          onValueChange={(next) => {
            const picked = tabs.find(([value]) => value === next[0]);
            if (picked) setTab(picked[0]);
          }}
        >
          {tabs.map(([value, label, count]) => (
            <Toggle key={value} value={value}>
              {label}
              {count === null ? null : (
                <span className="text-secondary-label tabular-nums">{count}</span>
              )}
            </Toggle>
          ))}
        </ToggleGroup>
      </nav>
      <div className="flex min-h-0 flex-1">
        <div
          className={cn(
            "min-h-0 min-w-0 flex-1 flex-col overflow-y-auto @min-[52rem]/swarm:flex @min-[52rem]/swarm:w-96 @min-[52rem]/swarm:flex-none @min-[52rem]/swarm:bg-foreground/4 @min-[84rem]/swarm:contents",
            tab === "messages" ? "hidden" : "flex",
          )}
        >
          <div
            className={cn(
              "@min-[52rem]/swarm:block @min-[84rem]/swarm:w-96 @min-[84rem]/swarm:shrink-0 @min-[84rem]/swarm:overflow-y-auto @min-[84rem]/swarm:bg-foreground/4",
              tab !== "agents" && "hidden",
            )}
          >
            <SwarmAgents
              details={details}
              threadRef={threadRef}
              messages={history.messages}
              highlighted={highlighted}
              onHighlight={setHighlighted}
              stop={active && permitted ? (name) => void run({ action: "kill", name }) : null}
              stopDisabled={busy}
            />
          </div>
          <div
            className={cn(
              "@min-[52rem]/swarm:mt-4 @min-[52rem]/swarm:block @min-[84rem]/swarm:order-last @min-[84rem]/swarm:mt-0 @min-[84rem]/swarm:w-104 @min-[84rem]/swarm:shrink-0 @min-[84rem]/swarm:overflow-y-auto @min-[84rem]/swarm:bg-foreground/4 @min-[84rem]/swarm:pt-2",
              tab !== "map" && "hidden",
            )}
          >
            <SwarmMap
              details={details}
              threadRef={threadRef}
              messages={history.messages}
              awake={
                new Set([
                  ...working,
                  ...peers.filter((peer) => peer.state === "error").map((peer) => peer.name),
                ])
              }
              highlighted={highlighted}
              onHighlight={setHighlighted}
            />
            {history.earlier ? (
              <div className="flex items-center justify-center gap-2 pb-3 text-xs text-secondary-label">
                {gt`Counts the last ${{ count: history.messages.length }} messages`}
                <Button
                  size="xs"
                  variant="ghost"
                  disabled={history.loadingEarlier}
                  onClick={history.earlier}
                >
                  <T>Count more</T>
                </Button>
              </div>
            ) : null}
          </div>
        </div>
        <section
          aria-label={gt`Messages`}
          className={cn(
            "min-h-0 min-w-0 flex-1 flex-col @min-[52rem]/swarm:flex",
            tab === "messages" ? "flex" : "hidden",
          )}
        >
          <SwarmMessages details={details} threadRef={threadRef} history={history} />
          <SwarmComposer environmentId={environmentId} details={details} onSent={refresh} />
        </section>
      </div>
    </div>
  );
}
