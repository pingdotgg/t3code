import { Link } from "@tanstack/react-router";
import type {
  PipelineGraph,
  PipelineReferenceLink,
  PipelineResolvedReference,
} from "@t3tools/contracts/pipelineKnowledge";
import { formatReferenceUri, parseReferenceUri } from "@t3tools/shared/pipelineReferences";
import { ArrowDownLeft, ArrowUpRight, Link2, Plus, Unlink2 } from "lucide-react";
import { msg, T, useGT, useMessages } from "gt-react";
import { useId, useState } from "react";

import { pipelineKnowledge } from "~/state/pipelineKnowledge";
import { useEnvironmentQuery } from "~/state/query";
import { useDebouncedValue } from "~/state/queries";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import type { KnowledgeViewProps } from "./KnowledgePanel";
import { ReferenceKindBadge } from "./ReferenceKindBadge";

export function ReferenceGraph(
  props: KnowledgeViewProps & { readonly initialUri?: string | undefined },
) {
  const [center, setCenter] = useState(
    props.initialUri ?? (props.threadId ? formatReferenceUri("thread", props.threadId) : ""),
  );
  const [depth, setDepth] = useState<"1" | "2">("1");
  const [adding, setAdding] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const graph = useEnvironmentQuery(
    center
      ? pipelineKnowledge.graph({
          environmentId: props.environmentId,
          input: { uri: center, depth, ...(props.threadId ? { threadId: props.threadId } : {}) },
        })
      : null,
  );
  const writeLink = useAtomCommand(pipelineKnowledge.setLink);
  const m = useMessages();
  const gt = useGT();
  const cards = new Map(graph.data?.nodes.map((node) => [node.uri, node]));
  const current = cards.get(center);
  const focus = (uri: string) => {
    setCenter(uri);
    setAdding(false);
    setFailed(false);
  };
  const changeLink = async (fromUri: string, toUri: string, remove: boolean) => {
    setBusy(true);
    setFailed(false);
    try {
      const result = await writeLink({
        environmentId: props.environmentId,
        input: { fromUri, toUri, remove },
      }).finally(() => setBusy(false));
      if (result._tag === "Success") {
        graph.refresh();
        setAdding(false);
      } else setFailed(true);
    } catch {
      setFailed(true);
    }
  };
  const removeControl = (edge: PipelineReferenceLink) =>
    edge.source === "manual" && props.canWrite ? (
      <Button
        type="button"
        size="icon-xs"
        variant="ghost"
        disabled={busy}
        aria-label={m(msg("Remove manual link"))}
        onClick={() => void changeLink(edge.fromUri, edge.toUri, true)}
      >
        <Unlink2 aria-hidden className="size-3.5" />
      </Button>
    ) : null;

  return (
    <div className="space-y-4">
      <ReferenceSearch {...props} label={m(msg("Find a reference"))} onPick={focus} />
      {center ? (
        <div className="space-y-2 rounded-lg border border-border bg-card p-2.5">
          <div className="flex flex-wrap items-center gap-2">
            {current ? <ReferenceKindBadge kind={current.kind} /> : null}
            <h2 className="mr-auto min-w-0 break-words font-semibold text-sm">
              {current?.title ?? center}
            </h2>
            <Button
              size="xs"
              variant="outline"
              aria-pressed={depth === "2"}
              onClick={() => setDepth(depth === "1" ? "2" : "1")}
            >
              {gt`${{ depth }} hops`}
            </Button>
            <Button size="xs" variant="ghost" onClick={graph.refresh}>
              <T>Refresh</T>
            </Button>
          </div>
          {graph.data ? <GraphCanvas center={center} graph={graph.data} onFocus={focus} /> : null}
          {props.canWrite ? (
            <Button
              size="xs"
              variant="outline"
              aria-expanded={adding}
              onClick={() => setAdding(!adding)}
            >
              <Plus aria-hidden className="size-3.5" />
              <T>Manual link</T>
            </Button>
          ) : null}
          {adding ? (
            <ReferenceSearch
              {...props}
              label={m(msg("Link target"))}
              excluded={center}
              disabled={busy}
              onPick={(uri) => void changeLink(center, uri, false)}
            />
          ) : null}
        </div>
      ) : null}
      {graph.error || failed ? (
        <p role="alert" className="text-destructive-foreground text-sm">
          <T>Could not read or update the reference graph.</T>
        </p>
      ) : null}
      {graph.data ? (
        <>
          <section className="space-y-2">
            <h2 className="font-semibold text-sm">
              <T>Backlinks</T>
            </h2>
            {graph.data.backlinks.length === 0 ? (
              <p className="text-secondary-label text-sm">
                <T>No incoming links.</T>
              </p>
            ) : null}
            {graph.data.backlinks.map((edge) => {
              const title = edge.threadTitle ?? cards.get(edge.fromUri)?.title ?? edge.fromUri;
              return (
                <article
                  key={`${edge.fromUri}:${edge.source}`}
                  className="space-y-1 rounded-lg border border-border p-2.5"
                >
                  <div className="flex items-center gap-2">
                    <ArrowDownLeft aria-hidden className="size-3.5 shrink-0 text-icon-muted" />
                    {edge.threadId ? (
                      <Link
                        className="mr-auto min-w-0 truncate font-medium text-sm hover:underline"
                        to="/$environmentId/$threadId"
                        params={{ environmentId: props.environmentId, threadId: edge.threadId }}
                      >
                        {title}
                      </Link>
                    ) : (
                      <button
                        type="button"
                        className="mr-auto min-w-0 truncate text-start font-medium text-sm hover:underline"
                        onClick={() => focus(edge.fromUri)}
                      >
                        {title}
                      </button>
                    )}
                    {removeControl(edge)}
                  </div>
                  <div className="flex flex-wrap gap-2 text-secondary-label text-xs">
                    {edge.role === "user" ? (
                      <span>
                        <T>User</T>
                      </span>
                    ) : edge.role === "assistant" ? (
                      <span>
                        <T>Assistant</T>
                      </span>
                    ) : null}
                    <time dateTime={edge.createdAt}>
                      {new Date(edge.createdAt).toLocaleString()}
                    </time>
                  </div>
                  {edge.excerpt ? (
                    <p className="break-words text-sm">
                      {edge.excerpt.before}
                      <mark className="rounded bg-warning/20 text-foreground">
                        {edge.excerpt.match}
                      </mark>
                      {edge.excerpt.after}
                    </p>
                  ) : null}
                </article>
              );
            })}
          </section>
          <section className="space-y-2">
            <h2 className="font-semibold text-sm">
              <T>Outlinks</T>
            </h2>
            {graph.data.outlinks.length === 0 ? (
              <p className="text-secondary-label text-sm">
                <T>No outgoing links.</T>
              </p>
            ) : null}
            <ul className="space-y-1">
              {graph.data.outlinks.map((edge) => (
                <li key={`${edge.toUri}:${edge.source}`} className="flex items-center gap-2">
                  <ArrowUpRight aria-hidden className="size-3.5 shrink-0 text-icon-muted" />
                  <button
                    type="button"
                    className="mr-auto min-w-0 truncate text-start text-sm hover:underline"
                    onClick={() => focus(edge.toUri)}
                  >
                    {cards.get(edge.toUri)?.title ?? edge.label ?? edge.toUri}
                  </button>
                  <ReferenceKindBadge kind={edge.toKind} />
                  {removeControl(edge)}
                </li>
              ))}
            </ul>
          </section>
        </>
      ) : null}
    </div>
  );
}

function ReferenceSearch(
  props: KnowledgeViewProps & {
    readonly label: string;
    readonly excluded?: string;
    readonly disabled?: boolean;
    readonly onPick: (uri: string) => void;
  },
) {
  const [text, setText] = useState("");
  const query = useDebouncedValue(text.trim(), 130);
  const input = {
    q: query.slice(0, 200),
    ...(props.threadId ? { threadId: props.threadId } : {}),
    ...(props.projectId ? { projectId: props.projectId } : {}),
  };
  const results = useEnvironmentQuery(
    query && query === text.trim()
      ? pipelineKnowledge.search({
          environmentId: props.environmentId,
          input,
        })
      : null,
  );
  const direct = parseReferenceUri(text);
  const matches = (results.data ?? []).filter(({ uri }) => uri !== props.excluded);
  const pick = (uri: string) => {
    setText("");
    props.onPick(uri);
  };
  return (
    <div className="space-y-1.5">
      <form
        className="flex gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          const uri = direct?.uri ?? matches[0]?.uri;
          if (uri && uri !== props.excluded && !props.disabled) pick(uri);
        }}
      >
        <div className="min-w-0 flex-1">
          <Input
            aria-label={props.label}
            placeholder={props.label}
            value={text}
            maxLength={4096}
            onChange={(event) => setText(event.currentTarget.value)}
            disabled={props.disabled}
          />
        </div>
        <Button
          type="submit"
          size="sm"
          variant="outline"
          disabled={props.disabled || !(direct || matches.length)}
        >
          <Link2 aria-hidden className="size-3.5" />
          {props.excluded ? <T>Link</T> : <T>Focus</T>}
        </Button>
      </form>
      {matches.length > 0 ? (
        <ul className="max-h-44 divide-y divide-border overflow-y-auto rounded-lg border border-border">
          {matches.slice(0, 10).map((item) => (
            <li key={item.uri}>
              <button
                type="button"
                className="flex w-full items-center justify-between gap-1 px-2.5 py-1.5 text-start text-sm hover:bg-accent"
                disabled={props.disabled}
                onClick={() => pick(item.uri)}
              >
                <span className="truncate">{item.title}</span>
                <ReferenceKindBadge kind={item.kind} />
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

const centerPoint = { x: 180, y: 112 };
function nodePoints(nodes: readonly PipelineResolvedReference[], center: string) {
  const surrounding = nodes.filter(({ uri }) => uri !== center).slice(0, 10);
  return new Map([
    [center, centerPoint] as const,
    ...surrounding.map(({ uri }, index) => {
      const angle = (index * Math.PI * 2) / surrounding.length - Math.PI / 2;
      return [
        uri,
        { x: centerPoint.x + 129 * Math.cos(angle), y: centerPoint.y + 77 * Math.sin(angle) },
      ] as const;
    }),
  ]);
}

function GraphCanvas(props: {
  readonly center: string;
  readonly graph: typeof PipelineGraph.Type;
  readonly onFocus: (uri: string) => void;
}) {
  const m = useMessages();
  const arrow = useId();
  const points = nodePoints(props.graph.nodes, props.center);
  return (
    <svg
      viewBox="0 0 360 224"
      aria-label={m(msg("Reference neighborhood"))}
      role="group"
      className="w-full rounded-md border border-border bg-muted/40"
    >
      <defs>
        <marker
          id={arrow}
          markerWidth="6"
          markerHeight="6"
          refX="6"
          refY="3"
          orient="auto"
          markerUnits="userSpaceOnUse"
        >
          <path d="M 0 0 L 6 3 L 0 6 z" className="fill-muted-foreground" />
        </marker>
      </defs>
      {props.graph.edges.map((edge) => {
        const from = points.get(edge.fromUri);
        const to = points.get(edge.toUri);
        if (!from || !to) return null;
        const dx = to.x - from.x;
        const dy = to.y - from.y;
        const length = Math.hypot(dx, dy) || 1;
        const ux = dx / length;
        const uy = dy / length;
        return (
          <line
            key={`${edge.fromUri}:${edge.toUri}:${edge.source}`}
            x1={from.x + ux * 12}
            y1={from.y + uy * 12}
            x2={to.x - ux * 13}
            y2={to.y - uy * 13}
            markerEnd={`url(#${arrow})`}
            strokeWidth="1.2"
            strokeDasharray={edge.source === "manual" ? "4 3" : undefined}
            className="stroke-muted-foreground/65"
          />
        );
      })}
      {props.graph.nodes.map((node) => {
        const point = points.get(node.uri);
        if (!point) return null;
        const selected = node.uri === props.center;
        const display = node.title.length > 16 ? node.title.slice(0, 15) + "…" : node.title;
        return (
          <g
            key={node.uri}
            role="button"
            tabIndex={0}
            aria-label={node.title}
            aria-pressed={selected}
            className="cursor-pointer outline-none focus-visible:[&>circle]:stroke-ring"
            onClick={() => props.onFocus(node.uri)}
            onKeyDown={(event) => {
              if (event.key !== "Enter" && event.key !== " ") return;
              event.preventDefault();
              props.onFocus(node.uri);
            }}
          >
            <circle
              cx={point.x}
              cy={point.y}
              r={selected ? 11 : 8}
              strokeWidth={2}
              className={
                selected ? "fill-primary stroke-primary/30" : "fill-background stroke-primary/70"
              }
            />
            <text
              x={point.x}
              y={point.y + 24}
              textAnchor="middle"
              className="fill-foreground font-medium text-3xs [paint-order:stroke] stroke-background stroke-2"
            >
              {display}
            </text>
          </g>
        );
      })}
    </svg>
  );
}
