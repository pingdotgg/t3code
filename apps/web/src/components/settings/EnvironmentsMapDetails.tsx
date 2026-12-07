import { useAtomValue } from "@effect/atom-react";
import { connectionStatusTitle } from "@t3tools/client-runtime/connection";
import type { PeerLinkHealth } from "@t3tools/client-runtime/state/peerLinks";
import {
  AuthMcpClientAccess,
  type EnvironmentId,
  resolveEnvironmentMachineKind,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { T, useGT, useMessages, plural, part, n } from "gt-react";
import {
  ArrowRightIcon,
  ClockAlertIcon,
  PlusIcon,
  ShieldIcon,
  TriangleAlertIcon,
  XIcon,
} from "lucide-react";
import { LegendList } from "@legendapp/list/react";
import { type ReactNode, useRef, useState } from "react";

import { environmentCatalog } from "~/connection/catalog";
import { cn } from "~/lib/utils";
import type { EnvironmentPresentation } from "~/state/environments";
import {
  type AddEnvironmentPrefill,
  useLinkedEnvironmentConnector,
} from "~/state/linkedThreadView";
import { peerLinkEnvironment } from "~/state/peerLinks";
import { useForwardedAccess } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { useClientSettings } from "../../hooks/useSettings";
import { accessConfig } from "../auth/ConnectAgentSurface";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { formatAccessTimestamp } from "./ConnectionsSettings.logic";
import { EnvironmentRow, EnvironmentTransportLabel } from "./EnvironmentRow";
import {
  type FleetEnvironmentNode,
  type FleetFocus,
  type FleetGraph,
  type FleetLinkEdge,
  type FleetNode,
  type FleetStack,
  fleetLinkBackOffered,
  fleetNameMatches,
  fleetSummary,
  fleetTwoWayLinks,
  isLinkEdge,
  isRouteEdge,
  linkNeedsAttention,
  linkTroubleRank,
} from "./environmentsMap.logic";
import { peerLinkStatusText, useForgetPeerLink } from "./LinkedEnvironmentsSettings";
import { savedBackendStatus } from "./SavedEnvironmentRows";

type GT = ReturnType<typeof useGT>;

const ACCESS_LEVELS = AuthMcpClientAccess.literals;
export const accessLevel = (access: AuthMcpClientAccess) => ACCESS_LEVELS.indexOf(access);

/** Colour says how a link is doing; a healthy one stays neutral so trouble stands out. */
export function healthTone(health: PeerLinkHealth): string {
  if (health.kind === "expired" || health.kind === "failing") return "text-destructive";
  if (health.kind === "unreachable") return "text-muted-foreground";
  return health.expiresInDays === null ? "text-foreground/70" : "text-warning";
}

export function healthLabel(health: PeerLinkHealth, gt: GT): string {
  switch (health.kind) {
    case "expired":
      return gt({ context: "status of a link between two machines" })`Expired`;
    case "unreachable":
      return gt`Not answering`;
    case "failing":
      return gt({ context: "status of a link between two machines" })`Failing`;
    case "reachable":
      return health.expiresInDays === null
        ? gt`Reachable`
        : gt`${plural(
            { days: health.expiresInDays },
            {
              one: part`Expires in ${{ days: health.expiresInDays }} day`,
              other: part`Expires in ${{ days: health.expiresInDays }} days`,
            },
          )}`;
  }
}

/** Five rising bars, filled up to the access a link grants: read only is one, full access five. */
export function AccessMeter({
  access,
  className,
}: {
  access: AuthMcpClientAccess;
  className?: string;
}) {
  const level = accessLevel(access);
  return (
    <svg aria-hidden viewBox="0 0 19 12" className={cn("h-3 w-[19px] shrink-0", className)}>
      {ACCESS_LEVELS.map((step, index) => (
        <rect
          key={step}
          x={index * 4}
          y={8 - index * 2}
          width="3"
          height={4 + index * 2}
          rx="0.75"
          fill="currentColor"
          opacity={index <= level ? 1 : 0.22}
        />
      ))}
    </svg>
  );
}

export function HealthGlyph({ health }: { health: PeerLinkHealth }) {
  const tone = healthTone(health);
  if (health.kind === "expired") return <XIcon aria-hidden className={cn("size-3", tone)} />;
  if (health.kind === "failing") {
    return <TriangleAlertIcon aria-hidden className={cn("size-3", tone)} />;
  }
  if (health.kind === "unreachable") {
    return <span aria-hidden className="size-2 rounded-full border border-muted-foreground" />;
  }
  return health.expiresInDays === null ? (
    <span aria-hidden className="size-2 rounded-full bg-success forced-colors:border-4" />
  ) : (
    <ClockAlertIcon aria-hidden className={cn("size-3", tone)} />
  );
}

export interface FleetDetailsProps {
  readonly graph: FleetGraph;
  readonly stacks: ReadonlyArray<FleetStack>;
  readonly environments: ReadonlyArray<EnvironmentPresentation>;
  /** Why the account's T3 Connect machines are missing from the map, and how to ask again. */
  readonly connectProblem: { readonly message: string; readonly retry: () => void } | null;
  readonly selection: FleetFocus | null;
  /** The machine a map search landed on inside the selected stack. */
  readonly found: string | null;
  readonly onSelect: (focus: FleetFocus | null) => void;
  /** Opens the link flow from an environment, with no target picked yet. */
  readonly onLinkFrom: (sourceId: string) => void;
  /** Opens the link flow from a one-way link's target back to its source. */
  readonly onLinkBack: (edge: FleetLinkEdge) => void;
  readonly onToggleStack: (stackId: string) => void;
  /** The list's own row for a saved environment, or null where the list has none. */
  readonly renderSavedEnvironment: (environment: EnvironmentPresentation) => ReactNode;
  readonly renderConnectMachine: (environmentId: EnvironmentId) => ReactNode;
  /** Pairs with a machine seen only through a link, as that machine and at its address. */
  readonly onAddEnvironment: (target: AddEnvironmentPrefill) => void;
}

const SECTION = "px-3 py-3 sm:px-4";

/** What is selected on the map, with the controls the list keeps on each row. */
export function FleetDetails(props: FleetDetailsProps) {
  const { graph, stacks, selection, onSelect, connectProblem } = props;
  const gt = useGT();
  const panel = useRef<HTMLDivElement>(null);
  const links = graph.edges.filter(isLinkEdge);
  const node =
    selection?.kind === "node" ? graph.nodes.find((entry) => entry.id === selection.id) : undefined;
  const edge =
    selection?.kind === "edge" ? links.find((entry) => entry.id === selection.id) : undefined;
  const stack =
    selection?.kind === "stack" ? stacks.find((entry) => entry.id === selection.id) : undefined;
  const labelOf = (id: string) => graph.nodes.find((entry) => entry.id === id)?.label ?? "";
  const pair = edge === undefined ? undefined : fleetTwoWayLinks(graph).get(edge.id);
  // Choosing inside the panel replaces the control that was pressed, so focus stays on the panel.
  const selectWithin = (focus: FleetFocus) => {
    onSelect(focus);
    panel.current?.focus();
  };
  return (
    <div
      ref={panel}
      tabIndex={-1}
      role="group"
      aria-label={gt`Details`}
      className="min-h-20 border-t border-border/60 text-xs outline-none"
      onKeyDown={(event) => {
        if (event.key !== "Escape" || selection === null || event.target !== panel.current) return;
        // Base UI's dialog closes on a document Esc listener.
        event.stopPropagation();
        event.preventDefault();
        onSelect(null);
      }}
    >
      {connectProblem ? (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 border-b border-border/60 px-3 py-2 sm:px-4">
          <p className="min-w-0 flex-1 text-muted-foreground">
            <span className="font-medium text-destructive">
              <T>Could not load T3 Connect environments</T>
            </span>{" "}
            {connectProblem.message}
          </p>
          <Button size="xs" variant="outline" onClick={connectProblem.retry}>
            {gt`Try again`}
          </Button>
        </div>
      ) : null}
      {pair ? (
        <div className={SECTION}>
          <p className="mb-3 text-muted-foreground">{gt`Two links, one each way.`}</p>
          <div className="space-y-4">
            {[pair.forward, pair.back].map((link) => (
              <LinkDetails
                key={link.id}
                edge={link}
                sourceLabel={labelOf(link.from)}
                targetLabel={labelOf(link.to)}
                onSelect={selectWithin}
                {...(fleetLinkBackOffered(graph, link)
                  ? { onLinkBack: () => props.onLinkBack(link) }
                  : {})}
              />
            ))}
          </div>
        </div>
      ) : edge ? (
        <div className={SECTION}>
          <LinkDetails
            key={edge.id}
            edge={edge}
            sourceLabel={labelOf(edge.from)}
            targetLabel={labelOf(edge.to)}
            onSelect={selectWithin}
            {...(fleetLinkBackOffered(graph, edge)
              ? { onLinkBack: () => props.onLinkBack(edge) }
              : {})}
          />
        </div>
      ) : stack ? (
        <StackDetails
          key={`${stack.id}:${props.found ?? ""}`}
          stack={stack}
          graph={graph}
          links={links}
          environments={props.environments}
          found={props.found}
          onSelect={selectWithin}
          onToggle={() => props.onToggleStack(stack.id)}
        />
      ) : node ? (
        <NodeDetails {...props} key={node.id} node={node} links={links} onSelect={selectWithin} />
      ) : (
        <FleetSummary graph={graph} links={links} />
      )}
    </div>
  );
}

function Heading({ children, detail }: { children: ReactNode; detail?: ReactNode }) {
  return (
    <div className="mb-2 flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
      <h3 className="text-sm font-medium text-foreground">{children}</h3>
      {detail ? <span className="text-muted-foreground">{detail}</span> : null}
    </div>
  );
}

function FleetSummary({
  graph,
  links,
}: {
  readonly graph: FleetGraph;
  readonly links: ReadonlyArray<FleetLinkEdge>;
}) {
  const gt = useGT();
  const summary = fleetSummary(graph);
  const attention = links.filter((edge) => linkNeedsAttention(edge.health)).length;
  const { machines } = summary;
  return (
    <div className={SECTION}>
      <Heading
        detail={
          summary.loading
            ? gt`Loading links…`
            : attention > 0
              ? gt({
                  context: "after a count of links: how many of those links have a problem",
                })`${plural(
                  { count: attention },
                  {
                    one: part`${n} needs attention`,
                    other: part`${n} need attention`,
                  },
                )}`
              : null
        }
      >
        {summary.links !== null
          ? gt`${plural(
              { machines },
              {
                one: part`${n} machine`,
                other: part`${n} machines`,
              },
            )}, ${plural(
              { links: summary.links },
              {
                "=0": "no links",
                one: part`${n} link`,
                other: part`${n} links`,
              },
            )}`
          : gt`${plural(
              { machines },
              {
                one: part`${n} machine`,
                other: part`${n} machines`,
              },
            )}`}
      </Heading>
    </div>
  );
}

/** One link as a row: what it reaches, the access in words, where, and how it is doing. */
function LinkButton({
  edge,
  label,
  onSelect,
}: {
  readonly edge: FleetLinkEdge;
  readonly label: string;
  readonly onSelect: (focus: FleetFocus) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const attention = linkNeedsAttention(edge.health);
  return (
    <li>
      <button
        type="button"
        className="grid w-full cursor-pointer grid-cols-[auto_minmax(0,1fr)_minmax(0,1fr)_auto] items-center gap-x-3 rounded-md px-1.5 py-1 text-left outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset lg:grid-cols-[auto_minmax(0,10rem)_minmax(0,10rem)_minmax(0,1fr)_auto]"
        onClick={() => onSelect({ kind: "edge", id: edge.id })}
      >
        <AccessMeter access={edge.link.access} className="text-foreground/80" />
        <span className="truncate font-medium text-foreground">{label}</span>
        <span className="truncate text-foreground/80">
          {m(accessConfig[edge.link.access].label)}
        </span>
        <span className="hidden truncate font-mono text-2xs text-muted-foreground lg:block">
          {edge.link.urls[0]}
        </span>
        <span
          className={cn(
            "flex shrink-0 items-center gap-1.5",
            attention ? healthTone(edge.health) : "text-muted-foreground",
          )}
        >
          <HealthGlyph health={edge.health} />
          {attention
            ? healthLabel(edge.health, gt)
            : gt({ context: "the date a link between two machines stops working" })`Expires ${{
                date: formatAccessTimestamp(
                  DateTime.formatIso(edge.link.expiresAt),
                  timestampFormat,
                ),
              }}`}
        </span>
      </button>
    </li>
  );
}

const MEMBER_ROW_HEIGHT = 28;
const MEMBER_LIST_ROWS = 9;

interface StackMember {
  readonly id: string;
  readonly label: string;
  /** What the row says about the machine: its link's access, or why it is not connected. */
  readonly detail: string;
  readonly address: string | null;
  /** The link that most wants attention, for a machine known through links. */
  readonly worst: FleetLinkEdge | null;
}

/**
 * Every machine a stack stands for, however many: the list mounts only the rows in view, and
 * a machine's own details, with its actions, are one click away.
 */
function StackDetails({
  stack,
  graph,
  links,
  environments,
  found,
  onSelect,
  onToggle,
}: {
  readonly stack: FleetStack;
  readonly graph: FleetGraph;
  readonly links: ReadonlyArray<FleetLinkEdge>;
  readonly environments: ReadonlyArray<EnvironmentPresentation>;
  /** The machine a map search landed on: the list opens narrowed to it. */
  readonly found: string | null;
  readonly onSelect: (focus: FleetFocus) => void;
  readonly onToggle: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const nodeById = new Map(graph.nodes.map((node) => [node.id, node]));
  const [query, setQuery] = useState(found === null ? "" : (nodeById.get(found)?.label ?? ""));
  const memberIds = new Set(stack.memberIds);
  const incoming = new Map<string, FleetLinkEdge[]>();
  for (const edge of links) {
    if (!memberIds.has(edge.to)) continue;
    const into = incoming.get(edge.to);
    if (into === undefined) incoming.set(edge.to, [edge]);
    else into.push(edge);
  }
  const environmentById = new Map(
    environments.map((environment) => [environment.environmentId, environment]),
  );
  const members = stack.memberIds.flatMap((id): StackMember[] => {
    const node = nodeById.get(id);
    if (node === undefined || node.kind === "client") return [];
    if (node.kind === "target") {
      const into = incoming.get(id) ?? [];
      const worst = into.toSorted(
        (left, right) => linkTroubleRank(left.health) - linkTroubleRank(right.health),
      )[0];
      return [
        {
          id,
          label: node.label,
          detail:
            into.length === 1 && worst !== undefined
              ? m(accessConfig[worst.link.access].label)
              : gt`${plural(
                  { count: into.length },
                  {
                    one: part`${n} link in`,
                    other: part`${n} links in`,
                  },
                )}`,
          address: node.address,
          worst: worst ?? null,
        },
      ];
    }
    const environment = environmentById.get(node.environmentId);
    return [
      {
        id,
        label: node.label,
        detail: environment === undefined ? gt`Not added` : savedBackendStatus(environment, m).text,
        address: null,
        worst: null,
      },
    ];
  });
  const filtering = query.trim() !== "";
  const shown = filtering
    ? members.filter((member) => fleetNameMatches(member.label, query))
    : members;
  const range =
    stack.firstLabel === stack.lastLabel
      ? stack.firstLabel
      : `${stack.firstLabel} … ${stack.lastLabel}`;
  const sources = stack.sources.map((source) => nodeById.get(source.sourceId)?.label ?? "");
  const [only] = stack.sources;
  return (
    <div className={SECTION}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <Heading
          detail={(stack.kind === "environments"
            ? [
                gt`${plural(
                  { count: members.length },
                  {
                    one: part`${n} environment`,
                    other: part`${n} environments`,
                  },
                )}`,
                gt({ context: "these environments take part in no link" })`No links`,
              ]
            : [
                gt`${plural(
                  { machines: members.length },
                  {
                    one: part`${n} machine`,
                    other: part`${n} machines`,
                  },
                )}`,
                sources.join(", "),
                ...(stack.sources.length === 1 && only !== undefined
                  ? [m(accessConfig[only.access].label)]
                  : []),
                gt({
                  context:
                    "on a card for a group of linked machines: how many of them answer right now",
                })`${plural(
                  { reachable: stack.reachable },
                  {
                    "=0": "None reachable",
                    other: part`${n} reachable`,
                  },
                )}`,
              ]
          ).join(" · ")}
        >
          {range}
        </Heading>
        <Button size="xs" variant="outline" onClick={onToggle}>
          {stack.expanded
            ? gt({ context: "button: folds a group of machines back into one card" })`Collapse`
            : gt`Show on map`}
        </Button>
      </div>
      {members.length > MEMBER_LIST_ROWS ? (
        <div className="mb-1.5 flex items-center gap-3">
          <div className="w-56">
            {/* Native search inputs clear on Escape even during IME composition. */}
            <Input
              size="compact"
              type="text"
              role="searchbox"
              value={query}
              aria-label={gt`Filter these machines by name`}
              placeholder={gt`Filter by name`}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key !== "Escape" || event.defaultPrevented) return;
                if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
                const composing = event.nativeEvent.isComposing || event.keyCode === 229;
                if (!composing && !query && !event.repeat) return;
                event.stopPropagation();
                if (composing) return;
                event.preventDefault();
                setQuery("");
              }}
            />
          </div>
          {filtering ? (
            <span role="status" className="text-muted-foreground">
              {gt`${{ shown: shown.length }} of ${{ count: members.length }}`}
            </span>
          ) : null}
        </div>
      ) : null}
      <div
        className="-mx-1.5"
        style={{ height: Math.min(shown.length, MEMBER_LIST_ROWS) * MEMBER_ROW_HEIGHT }}
      >
        <LegendList<StackMember>
          data={shown}
          keyExtractor={(member) => member.id}
          estimatedItemSize={MEMBER_ROW_HEIGHT}
          drawDistance={MEMBER_ROW_HEIGHT * MEMBER_LIST_ROWS}
          recycleItems
          className="h-full overscroll-contain"
          renderItem={({ item }) => <MemberButton member={item} onSelect={onSelect} />}
        />
      </div>
    </div>
  );
}

function MemberButton({
  member,
  onSelect,
}: {
  readonly member: StackMember;
  readonly onSelect: (focus: FleetFocus) => void;
}) {
  const gt = useGT();
  const { worst } = member;
  const attention = worst !== null && linkNeedsAttention(worst.health);
  return (
    <button
      type="button"
      style={{ height: MEMBER_ROW_HEIGHT }}
      className="grid w-full cursor-pointer grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] items-center gap-x-3 rounded-md px-1.5 text-left outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset lg:grid-cols-[minmax(0,12rem)_minmax(0,10rem)_minmax(0,1fr)_auto]"
      onClick={() => onSelect({ kind: "node", id: member.id })}
    >
      <span className="truncate font-medium text-foreground">{member.label}</span>
      <span className="truncate text-foreground/80">{member.detail}</span>
      <span className="hidden truncate font-mono text-2xs text-muted-foreground lg:block">
        {member.address}
      </span>
      {worst === null ? (
        <span />
      ) : (
        <span
          className={cn(
            "flex shrink-0 items-center gap-1.5",
            attention ? healthTone(worst.health) : "text-muted-foreground",
          )}
        >
          <HealthGlyph health={worst.health} />
          {healthLabel(worst.health, gt)}
        </span>
      )}
    </button>
  );
}

function LinkAnother({
  node,
  onLinkFrom,
}: {
  readonly node: FleetEnvironmentNode;
  readonly onLinkFrom: (sourceId: string) => void;
}) {
  const gt = useGT();
  // The command's own permission, which follows the session as the node's snapshot cannot.
  const canLink = useAtomValue(peerLinkEnvironment.link.permissionAtom(node.environmentId));
  if (!canLink || node.linking !== "ready") return null;
  return (
    <Button size="xs" onClick={() => onLinkFrom(node.id)}>
      <PlusIcon className="size-3" />
      {gt({ context: "verb, links an environment" })`Link`}
    </Button>
  );
}

function Reconnect({ environment }: { readonly environment: EnvironmentPresentation }) {
  const gt = useGT();
  const m = useMessages();
  const retryNow = useAtomCommand(environmentCatalog.retryNow);
  const { phase } = environment.connection;
  if (!environment.entry.enabled || phase === "connected" || phase === "unsupported") return null;
  return (
    <div className="flex flex-wrap items-center gap-2">
      <span className="text-muted-foreground">{savedBackendStatus(environment, m).text}</span>
      <Button
        size="xs"
        variant="outline"
        disabled={phase === "connecting"}
        onClick={() => void retryNow(environment.environmentId)}
      >
        {gt`Reconnect`}
      </Button>
    </div>
  );
}

/** `via` names the environment this client reaches the machine through, when it does. */
function linksNote(node: FleetEnvironmentNode, via: string | null, gt: GT): string | null {
  if (node.phase !== "connected") {
    return gt`Not connected, so its links are not shown.`;
  }
  switch (node.outgoing) {
    case "off":
      return gt`To link from ${{ label: node.label }}, turn on Linked environments in its Labs settings.`;
    case "hidden":
      return via === null
        ? gt`This app was paired with ${{ label: node.label }} without access to its links, so it cannot show which machines it links to.`
        : gt`${{ label: node.label }} gave ${{ via }} access without its links, so this app, which reaches it through ${{ via }}, cannot show which machines it links to.`;
    case "unknown":
      return gt`Not connected, so its links are not shown.`;
    case "error":
      return gt`Could not load the links ${{ label: node.label }} holds: ${{ error: node.outgoingError ?? "" }}`;
    case "loading":
      return gt`Loading linked environments…`;
    case "loaded":
      return null;
  }
}

function LinkList({
  title,
  action,
  edges,
  labelOf,
  onSelect,
}: {
  readonly title: string | null;
  readonly action?: ReactNode;
  readonly edges: ReadonlyArray<FleetLinkEdge>;
  readonly labelOf: (edge: FleetLinkEdge) => string;
  readonly onSelect: (focus: FleetFocus) => void;
}) {
  return (
    <section>
      <div className="mb-1 flex min-h-6 items-center gap-3">
        {title === null ? null : <h4 className="font-medium text-foreground">{title}</h4>}
        {action}
      </div>
      {edges.length > 0 ? (
        <ul className="-mx-1.5 max-h-48 overflow-y-auto">
          {edges.map((edge) => (
            <LinkButton key={edge.id} edge={edge} label={labelOf(edge)} onSelect={onSelect} />
          ))}
        </ul>
      ) : null}
    </section>
  );
}

function NodeDetails({
  node,
  graph,
  links,
  environments,
  onSelect,
  onLinkFrom,
  renderSavedEnvironment,
  renderConnectMachine,
  onAddEnvironment,
}: Omit<FleetDetailsProps, "selection" | "found" | "stacks" | "onToggleStack" | "onSelect"> & {
  readonly node: FleetNode;
  readonly links: ReadonlyArray<FleetLinkEdge>;
  readonly onSelect: (focus: FleetFocus) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const labelOf = (id: string) => graph.nodes.find((entry) => entry.id === id)?.label ?? "";
  if (node.kind === "client") {
    const hosts = graph.nodes.filter((entry) => entry.kind === "environment");
    return (
      <div className={SECTION}>
        <Heading
          detail={gt`${{ connected: hosts.filter((entry) => entry.phase === "connected").length }} of ${{ total: hosts.length }} connected`}
        >
          {node.label}
        </Heading>
        <p className="text-muted-foreground">
          {gt`Each line from here is a saved route to an environment.`}
        </p>
      </div>
    );
  }
  const out = links.filter((edge) => edge.from === node.id);
  const incoming = links.filter((edge) => edge.to === node.id);
  const connectedSources = new Set(
    environments
      .filter((environment) => environment.connection.phase === "connected")
      .map((environment) => environment.environmentId),
  );
  const linkedFrom = (
    <LinkList
      title={gt`${plural(
        { count: incoming.length },
        {
          "=0": "No known machine links here",
          one: part`Linked from ${n} machine`,
          other: part`Linked from ${n} machines`,
        },
      )}`}
      edges={incoming}
      labelOf={(edge) => labelOf(edge.from)}
      onSelect={onSelect}
    />
  );
  if (node.kind === "connect") {
    return (
      <>
        {renderConnectMachine(node.environmentId)}
        <div className={cn(SECTION, "space-y-3 border-t border-border/60")}>
          <p className="max-w-2xl text-muted-foreground">
            {gt`Add ${{ label: node.label }} to this app to connect to it.`}
          </p>
          {incoming.length > 0 ? linkedFrom : null}
        </div>
      </>
    );
  }
  if (node.kind === "target") {
    // A machine linking here that this client is connected to can connect this client too.
    const through = incoming
      .filter((edge) => connectedSources.has(edge.sourceEnvironmentId))
      .toSorted((left, right) => linkTroubleRank(left.health) - linkTroubleRank(right.health))[0];
    return (
      <div className={SECTION}>
        <div className="flex flex-wrap items-start justify-between gap-2">
          <Heading detail={gt`Known only through a link`}>{node.label}</Heading>
          <div className="flex flex-wrap items-center gap-2">
            {through === undefined ? null : (
              <AddThroughLink
                viaEnvironmentId={through.sourceEnvironmentId}
                viaLabel={labelOf(through.from)}
                environmentId={node.environmentId}
                label={node.label}
                onManual={onAddEnvironment}
              />
            )}
            <Button
              size="xs"
              variant="outline"
              title={gt`Pair ${{ label: node.label }} with a code from it`}
              onClick={() =>
                onAddEnvironment({
                  environmentId: node.environmentId,
                  label: node.label,
                  host: node.address,
                })
              }
            >
              <PlusIcon className="size-3" />
              {gt`Add environment`}
            </Button>
          </div>
        </div>
        {/* A machine known only through its links is its links, so each one is shown in full. */}
        <div className="space-y-4">
          {incoming.map((edge) => (
            <LinkDetails
              key={edge.id}
              edge={edge}
              sourceLabel={labelOf(edge.from)}
              targetLabel={node.label}
              onSelect={onSelect}
            />
          ))}
        </div>
        <p className="mt-3 max-w-2xl text-muted-foreground">
          {gt`Not connected, so its links are not shown.`}
        </p>
      </div>
    );
  }
  const environment = environments.find((entry) => entry.environmentId === node.environmentId);
  const saved = environment ? renderSavedEnvironment(environment) : null;
  const routes = graph.edges.filter(isRouteEdge).filter((edge) => edge.to === node.id);
  const via = (routes.find((edge) => edge.state === "in-use") ?? routes[0])?.via;
  const note = linksNote(node, typeof via === "string" ? via : null, gt);
  const loaded = node.outgoing === "loaded";
  return (
    <>
      {saved ??
        (environment ? (
          <EnvironmentRow
            kind={resolveEnvironmentMachineKind(environment.serverConfig)}
            label={environment.label}
            subtitle={
              <>
                <EnvironmentTransportLabel environment={environment} />
                {" · "}
                {connectionStatusTitle(environment.connection, m)}
                {environment.serverConfig
                  ? ` · ${environment.serverConfig.environment.serverVersion}`
                  : ""}
              </>
            }
          />
        ) : null)}
      <div className={cn(SECTION, "space-y-3 border-t border-border/60")}>
        {environment ? (
          <ForwardedAccess environmentId={environment.environmentId} label={environment.label} />
        ) : null}
        {environment && saved !== null ? <Reconnect environment={environment} /> : null}
        {note ? <p className="max-w-2xl text-muted-foreground">{note}</p> : null}
        <LinkList
          title={
            loaded
              ? gt`${plural(
                  { count: out.length },
                  {
                    "=0": "Links to no one",
                    one: part`Links to ${n} machine`,
                    other: part`Links to ${n} machines`,
                  },
                )}`
              : null
          }
          action={<LinkAnother node={node} onLinkFrom={onLinkFrom} />}
          edges={out}
          labelOf={(edge) => labelOf(edge.to)}
          onSelect={onSelect}
        />
        {linkedFrom}
      </div>
    </>
  );
}

/**
 * Connects this client to a machine another one links to, through that one: at the machine's own
 * address when this device reaches it, else at the path where the linking machine forwards it.
 */
/** What an environment reached through another one's forward lets this app do, when not all. */
function ForwardedAccess({
  environmentId,
  label,
}: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}) {
  const gt = useGT();
  const access = useForwardedAccess(environmentId);
  if (access === null) return null;
  return (
    <SharedTooltipTrigger
      render={
        <span className="inline-flex items-center gap-1 rounded-md border border-border/60 px-1.5 py-0.5 text-muted-foreground">
          <ShieldIcon className="size-3" />
          {access === "threads" ? gt`Threads only` : gt`Limited access`}
        </span>
      }
      label={
        access === "threads"
          ? gt`${{ label }} lets this app read and run threads, and nothing else`
          : gt`${{ label }} lets this app do less than a client paired with it directly`
      }
    />
  );
}

/**
 * Connects this client to a machine another one links to, through that one: at the machine's own
 * address when this device reaches it, else at the path where the linking machine forwards it,
 * which takes a pairing code from the machine the first time.
 */
function AddThroughLink({
  viaEnvironmentId,
  viaLabel,
  environmentId,
  label,
  onManual,
}: {
  readonly viaEnvironmentId: EnvironmentId;
  readonly viaLabel: string;
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly onManual: (target: AddEnvironmentPrefill) => void;
}) {
  const gt = useGT();
  const connect = useLinkedEnvironmentConnector(viaEnvironmentId);
  const [phase, setPhase] = useState<
    "idle" | "connecting" | "unreachable" | "code" | "code_refused"
  >("idle");
  const [code, setCode] = useState("");
  const run = async (forwardPairingCode?: string) => {
    setPhase("connecting");
    const outcome = await connect({
      environmentId,
      label,
      ...(forwardPairingCode === undefined ? {} : { forwardPairingCode }),
    });
    switch (outcome.type) {
      case "unreachable":
        setPhase("unreachable");
        return;
      case "forward_code":
        setPhase(outcome.refused ? "code_refused" : "code");
        return;
      case "manual":
        setPhase("idle");
        onManual({ environmentId, label: outcome.label, host: outcome.host });
        return;
      case "connected":
        // The machine turns into a saved environment of this client and this panel goes.
        setPhase("idle");
        return;
    }
  };
  const connecting = phase === "connecting";
  if (phase === "code" || phase === "code_refused" || (connecting && code.trim() !== "")) {
    const trimmed = code.trim();
    return (
      <form
        className="flex flex-wrap items-center gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (trimmed !== "") void run(trimmed);
        }}
      >
        {phase === "code_refused" ? (
          <span className="inline-flex items-center gap-1 text-warning">
            <TriangleAlertIcon className="size-3" />
            {gt`${{ label }} did not take that code`}
          </span>
        ) : null}
        <Input
          size="sm"
          className="w-48"
          autoFocus
          aria-label={gt`Pairing code from ${{ label }}`}
          placeholder={gt`Pairing code from ${{ label }}`}
          value={code}
          disabled={connecting}
          onChange={(event) => setCode(event.target.value)}
        />
        <Button
          size="xs"
          type="submit"
          disabled={connecting || trimmed === ""}
          title={gt`Connect to ${{ label }} through ${{ via: viaLabel }} with this code`}
        >
          {connecting ? <Spinner size="xs" /> : <ArrowRightIcon className="size-3" />}
          {gt({ context: "verb, connect to a machine" })`Connect`}
        </Button>
      </form>
    );
  }
  return (
    <>
      {phase === "unreachable" ? (
        <span className="inline-flex items-center gap-1 text-warning">
          <TriangleAlertIcon className="size-3" />
          {gt`${{ via: viaLabel }} cannot reach it now`}
        </span>
      ) : null}
      <Button
        size="xs"
        disabled={connecting}
        title={gt`Show ${{ label }}'s threads in this app, connected through ${{ via: viaLabel }}`}
        onClick={() => void run()}
      >
        {connecting ? <Spinner size="xs" /> : <ArrowRightIcon className="size-3" />}
        {gt`Add through ${{ via: viaLabel }}`}
      </Button>
    </>
  );
}

function LinkDetails({
  edge,
  sourceLabel,
  targetLabel,
  onSelect,
  onLinkBack,
}: {
  readonly edge: FleetLinkEdge;
  readonly sourceLabel: string;
  readonly targetLabel: string;
  readonly onSelect: (focus: FleetFocus) => void;
  /** Set where this app can link the target back to the source with no pasted code. */
  readonly onLinkBack?: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { link, health } = edge;
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const canUnlink = useAtomValue(
    peerLinkEnvironment.unlink.permissionAtom(edge.sourceEnvironmentId),
  );
  const { busy, forget } = useForgetPeerLink(edge.sourceEnvironmentId, link);
  const access = accessConfig[link.access];
  const when = (value: DateTime.Utc) =>
    formatAccessTimestamp(DateTime.formatIso(value), timestampFormat);
  const term = "text-muted-foreground";
  const endpoint =
    "cursor-pointer rounded-sm font-medium text-foreground underline-offset-2 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset";
  return (
    <div>
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <h3 className="flex min-w-0 flex-wrap items-center gap-1.5 text-sm">
          <button
            type="button"
            className={endpoint}
            onClick={() => onSelect({ kind: "node", id: edge.from })}
          >
            {sourceLabel}
          </button>
          <ArrowRightIcon
            role="img"
            aria-label={gt({ context: "between two machine names: A links to B" })`links to`}
            className="size-3.5 text-muted-foreground"
          />
          <button
            type="button"
            className={endpoint}
            onClick={() => onSelect({ kind: "node", id: edge.to })}
          >
            {targetLabel}
          </button>
        </h3>
        <div className="flex items-center gap-2">
          {onLinkBack ? (
            <Button size="xs" variant="outline" onClick={onLinkBack}>
              {gt({ context: "button: also link the second machine to the first one" })`Link back…`}
            </Button>
          ) : null}
          {canUnlink ? (
            <Button
              size="xs"
              variant="destructive-outline"
              disabled={busy}
              onClick={() => void forget()}
            >
              {busy ? gt`Forgetting…` : gt`Forget`}
            </Button>
          ) : null}
        </div>
      </div>
      <dl className="grid max-w-2xl grid-cols-[auto_1fr] gap-x-4 gap-y-1.5">
        <dt className={term}>{gt({ context: "access level" })`Access`}</dt>
        <dd>
          <span className="flex items-center gap-2 font-medium text-foreground">
            <AccessMeter access={link.access} className="text-foreground/80" />
            {m(access.label)}
          </span>
          <span className="text-muted-foreground">{m(access.description)}</span>
        </dd>
        <dt className={term}>{gt({ context: "state of a link between two machines" })`Status`}</dt>
        <dd
          className={cn(
            "flex items-center gap-1.5",
            linkNeedsAttention(health) ? healthTone(health) : "text-foreground",
          )}
        >
          <HealthGlyph health={health} />
          {peerLinkStatusText(health, gt)}
        </dd>
        <dt className={term}>{gt({ context: "label before the date a link expires" })`Expires`}</dt>
        <dd className="text-foreground">{when(link.expiresAt)}</dd>
        <dt className={term}>{gt`Addresses`}</dt>
        <dd className="min-w-0 font-mono text-2xs break-all text-foreground">
          {link.urls.map((url) => (
            <span key={url} className="block">
              {url}
            </span>
          ))}
        </dd>
        <dt className={term}>{gt({ context: "label before the date a link was made" })`Linked`}</dt>
        <dd className="text-foreground">{when(link.linkedAt)}</dd>
        {link.lastReachedAt ? (
          <>
            <dt className={term}>{gt`Last reached`}</dt>
            <dd className="text-foreground">{when(link.lastReachedAt)}</dd>
          </>
        ) : null}
      </dl>
    </div>
  );
}
