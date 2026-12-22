import { useAtomValue } from "@effect/atom-react";
import { resolveSubagentMetadata } from "@t3tools/client-runtime/state/subagent-display";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  SWARM_COORDINATOR,
  swarmAgentState,
  swarmJob,
  swarmLook,
  swarmSnippet,
} from "@t3tools/client-runtime/swarm";
import type { ScopedThreadRef, SwarmDetails, SwarmMessage, SwarmPeer } from "@t3tools/contracts";
import { formatTokens } from "@t3tools/shared/usageFormat";
import * as DateTime from "effect/DateTime";
import { T, useGT, useLocale, useMessages, Var } from "gt-react";
import { ChevronDownIcon, SquareIcon } from "lucide-react";
import { type ReactNode, useId, useState } from "react";

import { cn } from "~/lib/utils";
import { useQuietThreadShell } from "~/state/entities";
import { providersIgnoringCheckedAtAtom } from "~/state/server";
import { environmentThreadShells } from "~/state/threads";
import ChatMarkdown from "../ChatMarkdown";
import { AgentElapsed } from "../chat/AgentElapsed";
import { Button } from "../ui/button";
import { SwarmAgentStateLabel, isResting } from "./SwarmAgentState";
import { SwarmAgentTrigger } from "./SwarmAgentTrigger";
import { SwarmAvatar } from "./SwarmAvatar";

const selectLatestReply = (shell: EnvironmentThreadShell | null) => {
  const message = shell?.source.latestVisibleMessage;
  return message?.role === "assistant" ? swarmSnippet(message.text) || null : null;
};

const ROW_CLASS = "flex min-w-0 flex-1 items-start gap-3 py-2.5 pl-3 text-left";

function AgentRow({
  avatar,
  name,
  model,
  state,
  time,
  job,
  line,
  failed = false,
}: {
  avatar: ReactNode;
  name: string;
  model: string | null;
  state: ReactNode;
  time?: ReactNode;
  job: string;
  /** The last thing the agent said, or why it failed. */
  line: string | null;
  failed?: boolean;
}) {
  return (
    <>
      {avatar}
      <span className="min-w-0 flex-1">
        <span className="flex min-w-0 items-baseline gap-2">
          <span className="shrink-0 font-medium text-foreground">{name}</span>
          <span className="min-w-0 flex-1 truncate text-xs text-secondary-label">{model}</span>
          <span className="flex shrink-0 items-baseline gap-1.5 text-xs">
            {state}
            {time ? <span className="text-secondary-label tabular-nums">{time}</span> : null}
          </span>
        </span>
        <span className="mt-0.5 block truncate leading-5">{job}</span>
        {line === null ? null : (
          <span
            className={cn(
              "line-clamp-2 leading-5 wrap-anywhere",
              failed ? "text-destructive-foreground" : "text-secondary-label",
            )}
          >
            {line}
          </span>
        )}
      </span>
    </>
  );
}

function useModelLabel(peer: Pick<SwarmPeer, "environmentId" | "providerInstanceId" | "model">) {
  const m = useMessages();
  const provider = useAtomValue(providersIgnoringCheckedAtAtom(peer.environmentId), (providers) =>
    providers?.find((entry) => entry.instanceId === peer.providerInstanceId),
  );
  return {
    model: resolveSubagentMetadata({ model: peer.model, provider }, m).modelLabel,
    account: provider?.displayName ?? peer.providerInstanceId,
  };
}

function CoordinatorRow({
  threadRef,
  lastMessage,
}: {
  threadRef: ScopedThreadRef;
  lastMessage: SwarmMessage | undefined;
}) {
  const gt = useGT();
  const shell = useQuietThreadShell(threadRef);
  const working = shell?.source.activityRunStatus != null;
  const { model } = useModelLabel({
    environmentId: threadRef.environmentId,
    providerInstanceId: shell?.modelSelection.instanceId ?? ("" as SwarmPeer["providerInstanceId"]),
    model: shell?.modelSelection.model ?? "",
  });
  return (
    <li className={cn(ROW_CLASS, "pr-10")}>
      <AgentRow
        avatar={
          <SwarmAvatar look={swarmLook([], SWARM_COORDINATOR)} size="medium" asleep={!working} />
        }
        name={SWARM_COORDINATOR}
        model={shell === null ? null : model}
        state={<SwarmAgentStateLabel state={working ? "working" : "waiting"} />}
        job={gt`Leads the others from this chat`}
        line={lastMessage ? swarmSnippet(lastMessage.text) : null}
      />
    </li>
  );
}

function PeerDetails({
  peer,
  account,
  threadRef,
  stop,
  stopDisabled,
}: {
  peer: SwarmPeer;
  account: string;
  threadRef: ScopedThreadRef;
  stop: (() => void) | null;
  stopDisabled: boolean;
}) {
  const gt = useGT();
  const locale = useLocale();
  const { tokens } = peer;
  const quota = peer.quota?.windows.filter(
    (window) => window.status === "available" && window.usedPercent !== null,
  );
  const facts: ReadonlyArray<readonly [string, ReactNode]> = [
    [
      gt`Account`,
      <>
        {account}
        {quota?.map((window) => (
          <span key={window.id} className="block tabular-nums">
            {gt`${{ label: window.label }}: ${{ percent: Math.round(window.usedPercent!) }}% used`}
          </span>
        ))}
      </>,
    ],
    [
      gt({ context: "git" })`Branch`,
      peer.workspaceMode === "inherit"
        ? gt`Shares another agent's folder`
        : (peer.branch ?? gt`None`),
    ],
    [
      gt`Tokens`,
      tokens.status === "unavailable"
        ? gt`Not reported`
        : gt`${{ input: formatTokens(tokens.input, locale) }} in, ${{ output: formatTokens(tokens.output, locale) }} out`,
    ],
  ];
  return (
    <div className="pr-3 pb-3 pl-15 text-sm">
      <div className="max-h-60 overflow-y-auto select-text">
        <ChatMarkdown
          text={peer.brief}
          cwd={peer.worktreePath ?? undefined}
          environmentId={peer.environmentId}
          threadRef={threadRef}
          headingLevelOffset={3}
          lineBreaks
        />
      </div>
      <dl className="mt-3 grid grid-cols-[4.5rem_minmax(0,1fr)] gap-x-3 gap-y-1 wrap-anywhere">
        {facts.map(([label, value]) => (
          <div key={label} className="contents">
            <dt className="text-secondary-label">{label}</dt>
            <dd className="select-text">{value}</dd>
          </div>
        ))}
      </dl>
      {stop === null ? null : (
        <div className="mt-3">
          <Button size="xs" variant="outline" disabled={stopDisabled} onClick={stop}>
            <SquareIcon aria-hidden className="size-3 fill-current" />
            <T>
              Stop <Var>{peer.name}</Var>
            </T>
          </Button>
        </div>
      )}
    </div>
  );
}

function PeerRow({
  peer,
  details,
  threadRef,
  lastMessage,
  highlighted,
  onHighlight,
  stop,
  stopDisabled,
}: {
  peer: SwarmPeer;
  details: SwarmDetails;
  threadRef: ScopedThreadRef;
  lastMessage: SwarmMessage | undefined;
  highlighted: boolean;
  onHighlight: (name: string | null) => void;
  stop: ((name: string) => void) | null;
  stopDisabled: boolean;
}) {
  const gt = useGT();
  const detailsId = useId();
  const [expanded, setExpanded] = useState(false);
  const { model, account } = useModelLabel(peer);
  const shell = useQuietThreadShell(peer);
  const latestReply = useAtomValue(
    environmentThreadShells.threadShellAtom(peer),
    selectLatestReply,
  );
  const state = swarmAgentState(peer, details.swarm, shell?.source ?? null);
  const startedAt = shell?.source.activityRunStartedAt ?? shell?.source.latestRunStartedAt;
  const posted = lastMessage ? swarmSnippet(lastMessage.text) : null;
  const { name } = peer;
  return (
    <li
      className={cn(highlighted && "bg-accent/60")}
      onPointerEnter={() => onHighlight(name)}
      onPointerLeave={() => onHighlight(null)}
    >
      <div className="flex items-start hover:bg-accent/60">
        <SwarmAgentTrigger panelRef={threadRef} peer={peer} className={ROW_CLASS}>
          <AgentRow
            avatar={
              <SwarmAvatar
                look={swarmLook(details.peers, name)}
                size="medium"
                asleep={isResting(state)}
              />
            }
            name={name}
            model={model}
            state={<SwarmAgentStateLabel state={state} />}
            time={
              state === "working" && startedAt ? (
                <AgentElapsed
                  agent={{
                    status: "running",
                    startedAt: DateTime.formatIso(startedAt),
                    completedAt: null,
                  }}
                  compact
                />
              ) : null
            }
            job={swarmJob(peer.brief)}
            line={
              state === "failed"
                ? (peer.lastError ?? posted)
                : isResting(state)
                  ? (posted ?? latestReply)
                  : (latestReply ?? posted)
            }
            failed={state === "failed"}
          />
        </SwarmAgentTrigger>
        <div className="flex w-10 shrink-0 justify-center pt-2">
          <Button
            size="icon-xs"
            variant="ghost-muted"
            aria-label={gt`Details about ${{ name }}`}
            aria-expanded={expanded}
            aria-controls={detailsId}
            onClick={() => setExpanded(!expanded)}
          >
            <ChevronDownIcon aria-hidden className={expanded ? "rotate-180" : undefined} />
          </Button>
        </div>
      </div>
      <div id={detailsId} hidden={!expanded}>
        {expanded ? (
          <PeerDetails
            peer={peer}
            account={account}
            threadRef={threadRef}
            stop={stop !== null && peer.state !== "killed" ? () => stop(name) : null}
            stopDisabled={stopDisabled}
          />
        ) : null}
      </div>
    </li>
  );
}

export function SwarmAgents({
  details,
  threadRef,
  messages,
  highlighted,
  onHighlight,
  stop,
  stopDisabled,
}: {
  details: SwarmDetails;
  threadRef: ScopedThreadRef;
  messages: ReadonlyArray<SwarmMessage>;
  highlighted: string | null;
  onHighlight: (name: string | null) => void;
  stop: ((name: string) => void) | null;
  stopDisabled: boolean;
}) {
  const gt = useGT();
  const locale = useLocale();
  const lastMessages = new Map<string, SwarmMessage>();
  for (const message of messages) {
    if (message.kind === "message") lastMessages.set(message.author, message);
  }
  const { tokens } = details;
  return (
    <>
      <ul aria-label={gt`Agents`}>
        <CoordinatorRow threadRef={threadRef} lastMessage={lastMessages.get(SWARM_COORDINATOR)} />
        {details.peers.map((peer) => (
          <PeerRow
            key={peer.name}
            peer={peer}
            details={details}
            threadRef={threadRef}
            lastMessage={lastMessages.get(peer.name)}
            highlighted={highlighted === peer.name}
            onHighlight={onHighlight}
            stop={stop}
            stopDisabled={stopDisabled}
          />
        ))}
      </ul>
      {details.peers.length === 0 ? (
        <p className="py-2 pr-3 pl-15 text-sm text-secondary-label">
          <T>The coordinator is about to add agents.</T>
        </p>
      ) : tokens.status === "unavailable" ? null : (
        <p className="py-2 pr-3 pl-15 text-xs text-secondary-label tabular-nums">
          {gt`${{ total: formatTokens(tokens.total, locale) }} tokens used by the agents so far`}
        </p>
      )}
    </>
  );
}
