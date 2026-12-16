import type {
  OrchestrationV2SwarmBoard,
  OrchestrationV2SwarmMember,
  OrchestrationV2SwarmMessage,
  OrchestrationV2SwarmOverview,
  ThreadId,
} from "@t3tools/contracts";
import { part, plural, T, useGT, Var } from "gt-react";
import {
  AlertTriangleIcon,
  ArrowDownIcon,
  ArrowUpRightIcon,
  ChevronDownIcon,
  LayoutDashboardIcon,
  MessageSquareTextIcon,
  NetworkIcon,
  RefreshCwIcon,
  UsersIcon,
} from "lucide-react";
import { Fragment, useEffect, useRef, useState } from "react";

import { cn } from "~/lib/utils";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { ScrollArea } from "../ui/scroll-area";

type SwarmTab = "overview" | "feed" | "members" | "graph";

const MENTION_TOKEN_RE = /(@[A-Za-z0-9][A-Za-z0-9_-]*|#\d+)/g;

function statusDotClass(status: OrchestrationV2SwarmMember["status"]) {
  if (status === "working") return "bg-success animate-pulse";
  if (status === "waiting") return "border border-warning bg-transparent";
  return "bg-muted-foreground/45";
}

function workstreamBadgeVariant(
  state: string,
): "success" | "info" | "warning" | "error" | "secondary" {
  switch (state) {
    case "done":
      return "success";
    case "active":
      return "info";
    case "blocked":
    case "review":
      return "warning";
    case "failed":
      return "error";
    default:
      return "secondary";
  }
}

function attentionBadgeVariant(severity: string): "error" | "warning" | "info" {
  if (severity === "high") return "error";
  if (severity === "med") return "warning";
  return "info";
}

function formatMessageTime(time: string | null) {
  if (!time) return "";
  const parsed = Date.parse(time);
  if (!Number.isFinite(parsed)) return time;
  return new Date(parsed).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

function SwarmPostBody(props: {
  readonly text: string;
  readonly knownMembers: ReadonlySet<string>;
  readonly onJumpSeq: (seq: number) => void;
}) {
  const parts = props.text.split(MENTION_TOKEN_RE);
  const tokens: Array<{ readonly key: string; readonly value: string }> = [];
  let offset = 0;
  for (const chunk of parts) {
    if (chunk) {
      tokens.push({ key: `${offset}:${chunk}`, value: chunk });
      offset += chunk.length;
    }
  }
  return (
    <div className="whitespace-pre-wrap break-words text-xs leading-relaxed text-foreground/90">
      {tokens.map(({ key, value: chunk }) => {
        if (chunk.startsWith("@")) {
          const handle = chunk.slice(1).toLowerCase();
          const known = handle === "all" || props.knownMembers.has(handle);
          return (
            <span
              key={key}
              className={cn(
                "rounded px-1 py-px font-medium",
                known ? "bg-primary/12 text-primary" : "bg-muted text-muted-foreground",
              )}
            >
              {chunk}
            </span>
          );
        }
        if (chunk.startsWith("#")) {
          const seq = Number.parseInt(chunk.slice(1), 10);
          if (Number.isFinite(seq) && seq > 0) {
            return (
              <button
                key={key}
                type="button"
                onClick={() => props.onJumpSeq(seq)}
                className="inline-flex cursor-pointer items-center rounded bg-muted px-1 py-px font-mono text-2xs font-medium text-foreground/80 hover:bg-accent"
              >
                {chunk}
              </button>
            );
          }
        }
        return <Fragment key={key}>{chunk}</Fragment>;
      })}
    </div>
  );
}

function SwarmOverviewTab(props: { readonly overview: OrchestrationV2SwarmOverview }) {
  const { overview } = props;
  const gt = useGT();
  return (
    <div className="flex flex-col gap-3 p-2.5">
      <div className="rounded-lg border border-border/70 bg-card/50 p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-2xs font-medium uppercase tracking-wider text-muted-foreground">
            <T>Overview</T>
          </span>
          {overview.phaseLabel ? (
            <Badge size="sm" variant="secondary">
              {overview.phaseIndex !== null && overview.phaseTotal !== null
                ? `${overview.phaseLabel} (${overview.phaseIndex}/${overview.phaseTotal})`
                : overview.phaseLabel}
            </Badge>
          ) : null}
        </div>
        {overview.headline ? (
          <p className="mt-1.5 text-xs font-medium text-foreground">{overview.headline}</p>
        ) : null}
      </div>

      {overview.attention.length > 0 ? (
        <section className="flex flex-col gap-1.5" aria-label={gt`Attention`}>
          <h3 className="px-0.5 text-2xs font-medium uppercase tracking-wider text-muted-foreground">
            <T>Attention</T>
          </h3>
          {overview.attention.map((item) => (
            <div
              key={item.id}
              className="flex flex-col gap-1 rounded-lg border border-border/70 bg-card/40 p-2.5"
            >
              <div className="flex items-center gap-1.5">
                <AlertTriangleIcon aria-hidden className="size-3.5 shrink-0 text-warning" />
                <span className="min-w-0 flex-1 truncate text-xs font-medium">{item.title}</span>
                <Badge size="sm" variant={attentionBadgeVariant(item.severity)}>
                  {item.kind}
                </Badge>
              </div>
              {item.why ? <p className="text-xs text-muted-foreground">{item.why}</p> : null}
            </div>
          ))}
        </section>
      ) : null}

      {overview.workstreams.length > 0 ? (
        <section className="flex flex-col gap-1.5" aria-label={gt`Workstreams`}>
          <h3 className="px-0.5 text-2xs font-medium uppercase tracking-wider text-muted-foreground">
            <T>Workstreams</T>
          </h3>
          {overview.workstreams.map((ws) => (
            <div
              key={ws.id}
              className="flex flex-col gap-1 rounded-lg border border-border/70 bg-card/40 p-2.5"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="min-w-0 flex-1 truncate text-xs font-medium">{ws.title}</span>
                <Badge size="sm" variant={workstreamBadgeVariant(ws.state)}>
                  {ws.state}
                </Badge>
              </div>
              {ws.owners.length > 0 ? (
                <div className="flex flex-wrap gap-1">
                  {ws.owners.map((owner) => (
                    <span
                      key={owner}
                      className="rounded bg-muted px-1.5 py-px font-mono text-2xs text-muted-foreground"
                    >
                      @{owner}
                    </span>
                  ))}
                </div>
              ) : null}
              {ws.note ? <p className="text-xs text-muted-foreground">{ws.note}</p> : null}
            </div>
          ))}
        </section>
      ) : null}

      {overview.milestones.length > 0 ? (
        <section className="flex flex-col gap-1" aria-label={gt`Milestones`}>
          <h3 className="px-0.5 text-2xs font-medium uppercase tracking-wider text-muted-foreground">
            <T>Milestones</T>
          </h3>
          <ul className="m-0 flex list-none flex-col gap-1 p-0">
            {overview.milestones.map((m) => (
              <li
                key={m.id}
                className="rounded-md border border-border/60 bg-card/30 px-2.5 py-1.5 text-xs text-foreground/90"
              >
                {m.text}
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {overview.risks.length > 0 ? (
        <section className="flex flex-col gap-1" aria-label={gt`Risks`}>
          <h3 className="px-0.5 text-2xs font-medium uppercase tracking-wider text-muted-foreground">
            <T>Risks</T>
          </h3>
          <ul className="m-0 flex list-none flex-col gap-1 p-0">
            {overview.risks.map((r) => (
              <li
                key={r.id}
                className="rounded-md border border-destructive/30 bg-destructive/5 px-2.5 py-1.5 text-xs text-foreground/90"
              >
                {r.text}
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}

function SwarmFeedTab(props: {
  readonly board: OrchestrationV2SwarmBoard;
  readonly highlightSeq: number | null;
  readonly onHighlightSeq: (seq: number | null) => void;
}) {
  const { board, highlightSeq, onHighlightSeq } = props;
  const gt = useGT();
  const [search, setSearch] = useState("");
  const [channel, setChannel] = useState<string>("all");
  const [sender, setSender] = useState<string>("all");
  const [follow, setFollow] = useState(true);
  const [expandedSeqs, setExpandedSeqs] = useState<ReadonlySet<number>>(() => new Set());
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const postRefs = useRef<Map<number, HTMLLIElement>>(new Map());

  const knownMembers = new Set(board.members.map((member) => member.name.toLowerCase()));

  const query = search.trim().toLowerCase();
  const filteredMessages = board.messages.filter((msg) => {
    if (channel !== "all" && msg.channel !== channel) return false;
    if (sender !== "all" && msg.agent !== sender) return false;
    if (!query) return true;
    return (
      msg.text.toLowerCase().includes(query) ||
      msg.agent.toLowerCase().includes(query) ||
      `#${msg.seq}`.includes(query)
    );
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the feed scrolled to the bottom DOM node while Follow is enabled
  useEffect(() => {
    if (follow && filteredMessages.length > 0) {
      bottomRef.current?.scrollIntoView({ block: "end" });
    }
  }, [follow, filteredMessages.length]);

  const jumpToSeq = (seq: number) => {
    setFollow(false);
    onHighlightSeq(seq);
    const el = postRefs.current.get(seq);
    if (el) {
      el.scrollIntoView({ behavior: "smooth", block: "center" });
    }
    window.setTimeout(() => onHighlightSeq(null), 2000);
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex flex-col gap-1.5 border-b border-border/60 p-2">
        <div className="flex items-center gap-1.5">
          <Input
            type="search"
            size="compact"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder={gt`Search board posts…`}
            aria-label={gt`Search board posts`}
            className="flex-1"
          />
          <Button
            size="xs"
            variant={follow ? "secondary" : "outline"}
            onClick={() => {
              setFollow((value) => !value);
              bottomRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
            }}
          >
            <ArrowDownIcon aria-hidden className="size-3" />
            <T>Follow</T>
          </Button>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {board.channels.length > 1 ? (
            <select
              aria-label={gt`Filter by channel`}
              value={channel}
              onChange={(event) => setChannel(event.target.value)}
              className="h-6 rounded-md border border-border bg-background px-1.5 text-2xs text-foreground outline-none"
            >
              <option value="all">{gt`All channels`}</option>
              {board.channels.map((ch) => (
                <option key={ch} value={ch}>
                  #{ch}
                </option>
              ))}
            </select>
          ) : null}

          <select
            aria-label={gt`Filter by member`}
            value={sender}
            onChange={(event) => setSender(event.target.value)}
            className="h-6 rounded-md border border-border bg-background px-1.5 text-2xs text-foreground outline-none"
          >
            <option value="all">{gt`From anyone`}</option>
            {board.members.map((member) => (
              <option key={member.name} value={member.name}>
                @{member.name}
              </option>
            ))}
          </select>

          {board.truncated ? (
            <span className="ml-auto text-2xs text-muted-foreground">
              <T>Showing latest posts</T>
            </span>
          ) : null}
        </div>
      </div>

      <ScrollArea scrollFade className="min-h-0 flex-1">
        {filteredMessages.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-1.5 p-6 text-center text-xs text-muted-foreground">
            <MessageSquareTextIcon aria-hidden className="size-5 opacity-60" />
            <p>
              <T>No matching posts yet.</T>
            </p>
          </div>
        ) : (
          <ul className="m-0 flex list-none flex-col gap-1.5 p-2">
            {filteredMessages.map((msg: OrchestrationV2SwarmMessage) => {
              const isLong = msg.text.length > 520;
              const isExpanded = expandedSeqs.has(msg.seq);
              const displayText = isLong && !isExpanded ? `${msg.text.slice(0, 520)}…` : msg.text;
              const highlighted = highlightSeq === msg.seq;
              return (
                <li
                  key={msg.seq}
                  ref={(node) => {
                    if (node) postRefs.current.set(msg.seq, node);
                    else postRefs.current.delete(msg.seq);
                  }}
                  className={cn(
                    "flex flex-col gap-1 rounded-lg border border-border/60 bg-card/35 p-2.5 transition-colors",
                    highlighted && "border-primary bg-primary/8",
                  )}
                >
                  <div className="flex items-center justify-between gap-2 text-2xs">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <span className="truncate font-semibold text-foreground">@{msg.agent}</span>
                      {msg.channel !== "main" ? (
                        <Badge size="sm" variant="outline">
                          #{msg.channel}
                        </Badge>
                      ) : null}
                      {msg.mentions.length > 0 ? (
                        <span className="truncate text-muted-foreground">
                          → {msg.mentions.map((m) => `@${m}`).join(" ")}
                        </span>
                      ) : msg.all ? (
                        <span className="text-muted-foreground">
                          <T>→ @all</T>
                        </span>
                      ) : null}
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5 text-muted-foreground tabular-nums">
                      <span>#{msg.seq}</span>
                      {msg.time ? <span>{formatMessageTime(msg.time)}</span> : null}
                    </div>
                  </div>

                  <SwarmPostBody
                    text={displayText}
                    knownMembers={knownMembers}
                    onJumpSeq={jumpToSeq}
                  />

                  {isLong ? (
                    <button
                      type="button"
                      onClick={() =>
                        setExpandedSeqs((prev) => {
                          const next = new Set(prev);
                          if (next.has(msg.seq)) next.delete(msg.seq);
                          else next.add(msg.seq);
                          return next;
                        })
                      }
                      className="self-start text-2xs font-medium text-primary hover:underline"
                    >
                      {isExpanded ? <T>Show less</T> : <T>Show more</T>}
                    </button>
                  ) : null}
                </li>
              );
            })}
            <div ref={bottomRef} />
          </ul>
        )}
      </ScrollArea>
    </div>
  );
}

function SwarmMembersTab(props: {
  readonly board: OrchestrationV2SwarmBoard;
  readonly childThreadByConversationId: ReadonlyMap<string, ThreadId>;
  readonly onOpenThread?: ((threadId: ThreadId) => void) | undefined;
}) {
  const { board, childThreadByConversationId, onOpenThread } = props;
  const gt = useGT();
  const killedCount = board.members.filter((m) => m.status === "killed").length;
  const hasLive = board.members.some((m) => m.status !== "killed");
  const [showKilled, setShowKilled] = useState(!hasLive);

  const rank = (m: OrchestrationV2SwarmMember) => {
    if (m.status === "working") return 0;
    if (m.status === "waiting") return 1;
    return 2;
  };
  const orderedMembers = [...board.members]
    .filter((m) => showKilled || m.status !== "killed")
    .sort((a, b) => {
      const diff = rank(a) - rank(b);
      if (diff !== 0) return diff;
      if (a.role === "coordinator" && b.role !== "coordinator") return -1;
      if (b.role === "coordinator" && a.role !== "coordinator") return 1;
      return a.name.localeCompare(b.name);
    });

  return (
    <div className="flex h-full min-h-0 flex-col">
      {killedCount > 0 && hasLive ? (
        <div className="flex items-center justify-between border-b border-border/60 px-2.5 py-1.5 text-2xs text-muted-foreground">
          <span>
            <T>
              <Var>{killedCount}</Var> stopped
            </T>
          </span>
          <button
            type="button"
            onClick={() => setShowKilled((v) => !v)}
            className="inline-flex cursor-pointer items-center gap-1 font-medium text-foreground hover:underline"
          >
            <ChevronDownIcon
              aria-hidden
              className={cn("size-3 transition-transform", showKilled && "rotate-180")}
            />
            {showKilled ? <T>Hide stopped</T> : <T>Show stopped</T>}
          </button>
        </div>
      ) : null}

      <ScrollArea scrollFade className="min-h-0 flex-1">
        <ul className="m-0 flex list-none flex-col gap-1.5 p-2">
          {orderedMembers.map((member) => {
            const linkedThreadId = childThreadByConversationId.get(member.conversationId);
            return (
              <li
                key={member.name}
                className="flex flex-col gap-1 rounded-lg border border-border/60 bg-card/35 p-2.5"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-2">
                    <span
                      className={cn("size-2 shrink-0 rounded-full", statusDotClass(member.status))}
                      aria-hidden
                    />
                    <span
                      className={cn(
                        "truncate text-xs font-semibold",
                        member.status === "killed" && "line-through opacity-70",
                      )}
                    >
                      @{member.name}
                    </span>
                    <Badge size="sm" variant="secondary">
                      {member.role}
                    </Badge>
                  </div>

                  <div className="flex shrink-0 items-center gap-1.5">
                    <span className="text-2xs text-muted-foreground">
                      {member.status === "working" ? (
                        <T>Working</T>
                      ) : member.status === "waiting" ? (
                        <T>Waiting</T>
                      ) : (
                        <T>Stopped</T>
                      )}
                    </span>
                    {linkedThreadId && onOpenThread ? (
                      <Button
                        size="icon-xs"
                        variant="ghost"
                        aria-label={gt`Open ${{ name: member.name }}`}
                        onClick={() => onOpenThread(linkedThreadId)}
                      >
                        <ArrowUpRightIcon aria-hidden className="size-3.5" />
                      </Button>
                    ) : null}
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-2xs text-muted-foreground tabular-nums">
                  {member.model ? <span className="truncate font-mono">{member.model}</span> : null}
                  <span>
                    {gt`${plural(
                      { count: member.posts },
                      {
                        one: part`${{ count: member.posts }} post`,
                        other: part`${{ count: member.posts }} posts`,
                      },
                    )}`}
                  </span>
                  <span>
                    {gt`${plural(
                      { count: member.steps },
                      {
                        one: part`${{ count: member.steps }} step`,
                        other: part`${{ count: member.steps }} steps`,
                      },
                    )}`}
                  </span>
                  {member.unread > 0 ? (
                    <span className="text-primary">
                      <T>
                        <Var>{member.unread}</Var> unread
                      </T>
                    </span>
                  ) : null}
                </div>

                {member.activity ? (
                  <p className="truncate font-mono text-2xs text-muted-foreground">
                    {member.activity}
                  </p>
                ) : null}
              </li>
            );
          })}
        </ul>
      </ScrollArea>
    </div>
  );
}

function SwarmGraphTab(props: { readonly board: OrchestrationV2SwarmBoard }) {
  const { board } = props;
  const gt = useGT();
  const [selectedMember, setSelectedMember] = useState<string | null>(null);
  const nodes = board.members;

  const cx = 180;
  const cy = 135;
  const rx = Math.min(130, Math.max(70, nodes.length * 16));
  const ry = Math.min(95, Math.max(55, nodes.length * 12));
  const layout = new Map<string, { x: number; y: number }>();
  nodes.forEach((node, index) => {
    const angle = (index / Math.max(1, nodes.length)) * Math.PI * 2 - Math.PI / 2;
    layout.set(node.name, {
      x: cx + Math.cos(angle) * rx,
      y: cy + Math.sin(angle) * ry,
    });
  });

  return (
    <ScrollArea scrollFade className="h-full min-h-0">
      <div className="flex flex-col gap-2.5 p-2.5">
        <div className="rounded-lg border border-border/70 bg-card/35 p-2">
          <svg
            viewBox="0 0 360 270"
            role="img"
            aria-label={gt`Swarm mention graph`}
            className="h-auto w-full"
          >
            <defs>
              <marker
                id="swarm-arrow"
                viewBox="0 0 10 10"
                refX="9"
                refY="5"
                markerWidth="5"
                markerHeight="5"
                orient="auto-start-reverse"
              >
                <path d="M 0 1 L 10 5 L 0 9 z" className="fill-muted-foreground/70" />
              </marker>
            </defs>

            {board.edges.map((edge) => {
              const from = layout.get(edge.from);
              const to = layout.get(edge.to);
              if (!from || !to) return null;
              const dx = to.x - from.x;
              const dy = to.y - from.y;
              const dist = Math.hypot(dx, dy) || 1;
              const pad = 20;
              const x1 = from.x + (dx / dist) * pad;
              const y1 = from.y + (dy / dist) * pad;
              const x2 = to.x - (dx / dist) * pad;
              const y2 = to.y - (dy / dist) * pad;
              const active =
                selectedMember === null ||
                edge.from === selectedMember ||
                edge.to === selectedMember;
              return (
                <line
                  key={`${edge.from}->${edge.to}`}
                  x1={x1}
                  y1={y1}
                  x2={x2}
                  y2={y2}
                  strokeWidth={Math.min(3.5, 1 + edge.count * 0.45)}
                  strokeDasharray={edge.direct === 0 ? "4 3" : undefined}
                  markerEnd="url(#swarm-arrow)"
                  className={cn(
                    "transition-opacity",
                    active ? "stroke-foreground/45 opacity-90" : "stroke-foreground/15 opacity-25",
                  )}
                />
              );
            })}

            {nodes.map((node) => {
              const pos = layout.get(node.name);
              if (!pos) return null;
              const isSelected = selectedMember === node.name;
              const fillDot =
                node.status === "working"
                  ? "#10b981"
                  : node.status === "waiting"
                    ? "#f59e0b"
                    : "#71717a";
              return (
                <g
                  key={node.name}
                  transform={`translate(${pos.x}, ${pos.y})`}
                  onClick={() =>
                    setSelectedMember((current) => (current === node.name ? null : node.name))
                  }
                  className="cursor-pointer"
                >
                  <rect
                    x={-44}
                    y={-13}
                    width={88}
                    height={26}
                    rx={13}
                    className={cn(
                      "fill-background stroke-border transition-colors",
                      isSelected && "stroke-primary stroke-2",
                    )}
                  />
                  <circle cx={-32} cy={0} r={3.5} fill={fillDot} />
                  <text
                    x={4}
                    y={3.5}
                    textAnchor="middle"
                    className="fill-foreground text-3xs font-medium"
                  >
                    {node.name.length > 10 ? `${node.name.slice(0, 9)}…` : node.name}
                  </text>
                </g>
              );
            })}
          </svg>
        </div>

        <div className="flex flex-col gap-1">
          <h3 className="px-0.5 text-2xs font-medium uppercase tracking-wider text-muted-foreground">
            <T>Interactions</T>
          </h3>
          {board.edges.length === 0 ? (
            <p className="px-0.5 text-xs text-muted-foreground">
              <T>No @mentions posted yet.</T>
            </p>
          ) : (
            <ul className="m-0 flex list-none flex-col gap-1 p-0">
              {board.edges
                .filter(
                  (edge) =>
                    selectedMember === null ||
                    edge.from === selectedMember ||
                    edge.to === selectedMember,
                )
                .sort((a, b) => b.count - a.count)
                .map((edge) => (
                  <li
                    key={`${edge.from}->${edge.to}`}
                    className="flex items-center justify-between rounded-md border border-border/60 bg-card/30 px-2.5 py-1 text-xs"
                  >
                    <span className="truncate font-mono text-2xs">
                      @{edge.from} → @{edge.to}
                    </span>
                    <span className="shrink-0 text-2xs text-muted-foreground tabular-nums">
                      {edge.count}
                      {edge.direct === 0 ? <T> (@all)</T> : null}
                    </span>
                  </li>
                ))}
            </ul>
          )}
        </div>
      </div>
    </ScrollArea>
  );
}

export function ThreadSwarmBoardPanel(props: {
  readonly board: OrchestrationV2SwarmBoard;
  readonly isRefreshing: boolean;
  readonly onRefresh: () => void;
  readonly childThreadByConversationId: ReadonlyMap<string, ThreadId>;
  readonly onOpenThread?: ((threadId: ThreadId) => void) | undefined;
}) {
  const { board, isRefreshing, onRefresh } = props;
  const gt = useGT();
  const [tab, setTab] = useState<SwarmTab>(board.overview !== null ? "overview" : "feed");
  const [highlightSeq, setHighlightSeq] = useState<number | null>(null);

  const activeTab: SwarmTab = tab === "overview" && board.overview === null ? "feed" : tab;
  const workingCount = board.members.filter((m) => m.status === "working").length;
  const waitingCount = board.members.filter((m) => m.status === "waiting").length;

  return (
    <div data-testid="thread-swarm-board-panel" className="flex h-full min-h-0 flex-col">
      <div className="flex flex-col gap-1.5 border-b border-border/60 px-2.5 py-2">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-1.5">
            <span
              className={cn(
                "size-2 shrink-0 rounded-full",
                workingCount > 0 ? "bg-success animate-pulse" : "bg-muted-foreground/45",
              )}
              aria-hidden
            />
            <span className="truncate text-xs font-semibold text-foreground">{board.title}</span>
          </div>
          <Button
            size="icon-xs"
            variant="ghost"
            disabled={isRefreshing}
            aria-label={gt`Refresh swarm board`}
            onClick={onRefresh}
          >
            <RefreshCwIcon aria-hidden className={cn("size-3.5", isRefreshing && "animate-spin")} />
          </Button>
        </div>

        <div className="flex items-center justify-between gap-2 text-2xs text-muted-foreground tabular-nums">
          <span>
            <T>
              <Var>{workingCount}</Var> working · <Var>{waitingCount}</Var> waiting ·{" "}
              <Var>{board.messages.length}</Var> posts
            </T>
          </span>
        </div>

        <div className="flex items-center gap-1" role="tablist" aria-label={gt`Swarm board views`}>
          {board.overview !== null ? (
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "overview"}
              onClick={() => setTab("overview")}
              className={cn(
                "inline-flex cursor-pointer items-center gap-1 rounded-md px-2 py-1 text-2xs font-medium transition-colors",
                activeTab === "overview"
                  ? "bg-accent text-foreground"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              <LayoutDashboardIcon aria-hidden className="size-3" />
              <T>Overview</T>
            </button>
          ) : null}
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "feed"}
            onClick={() => setTab("feed")}
            className={cn(
              "inline-flex cursor-pointer items-center gap-1 rounded-md px-2 py-1 text-2xs font-medium transition-colors",
              activeTab === "feed"
                ? "bg-accent text-foreground"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            <MessageSquareTextIcon aria-hidden className="size-3" />
            <T>Board</T>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "members"}
            onClick={() => setTab("members")}
            className={cn(
              "inline-flex cursor-pointer items-center gap-1 rounded-md px-2 py-1 text-2xs font-medium transition-colors",
              activeTab === "members"
                ? "bg-accent text-foreground"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            <UsersIcon aria-hidden className="size-3" />
            <T>Members</T>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "graph"}
            onClick={() => setTab("graph")}
            className={cn(
              "inline-flex cursor-pointer items-center gap-1 rounded-md px-2 py-1 text-2xs font-medium transition-colors",
              activeTab === "graph"
                ? "bg-accent text-foreground"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            <NetworkIcon aria-hidden className="size-3" />
            <T>Graph</T>
          </button>
        </div>
      </div>

      <div className="min-h-0 flex-1">
        {activeTab === "overview" && board.overview !== null ? (
          <ScrollArea scrollFade className="h-full min-h-0">
            <SwarmOverviewTab overview={board.overview} />
          </ScrollArea>
        ) : activeTab === "feed" ? (
          <SwarmFeedTab
            board={board}
            highlightSeq={highlightSeq}
            onHighlightSeq={setHighlightSeq}
          />
        ) : activeTab === "members" ? (
          <SwarmMembersTab
            board={board}
            childThreadByConversationId={props.childThreadByConversationId}
            onOpenThread={props.onOpenThread}
          />
        ) : (
          <SwarmGraphTab board={board} />
        )}
      </div>
    </div>
  );
}
