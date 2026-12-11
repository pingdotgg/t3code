import type { ScopedThreadRef, VcsGraphCommit } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { RefreshCwIcon } from "lucide-react";

import { useProject, useQuietThreadShell, useServerConfigs } from "~/state/entities";
import { useFilesystemReadAccess } from "~/state/filesystem";
import { useEnvironmentQuery } from "~/state/query";
import { reviewEnvironment } from "~/state/review";
import { Button } from "../ui/button";
import { layoutGitGraph } from "./gitGraphLayout";

const ROW_H = 28;
const MID_Y = ROW_H / 2;
const LANE_W = 14;
const LANE_COLORS = [
  "light-dark(#2a78d6, #3987e5)",
  "light-dark(#eb6834, #d95926)",
  "light-dark(#0aa672, #199e70)",
  "light-dark(#9c6903, #c98500)",
  "light-dark(#da6f98, #d55181)",
  "light-dark(#6250d6, #9085e9)",
] as const;

const laneX = (lane: number) => LANE_W / 2 + lane * LANE_W;
const laneColor = (lane: number) => LANE_COLORS[lane % LANE_COLORS.length]!;

function GitGraphMessage(props: { title: string; onRetry?: () => void }) {
  return (
    <div className="flex h-full min-h-0 flex-col items-center justify-center gap-3 p-4 text-center text-sm text-muted-foreground">
      <p className="break-words">{props.title}</p>
      {props.onRetry ? (
        <Button size="sm" variant="outline" onClick={props.onRetry}>
          <T>Try again</T>
        </Button>
      ) : null}
    </div>
  );
}

function GitGraphRows({ commits }: { commits: ReadonlyArray<VcsGraphCommit> }) {
  const { rows, maxLanes } = layoutGitGraph(commits);
  const width = Math.max(1, maxLanes) * LANE_W;
  return (
    <ol className="min-h-0 flex-1 overflow-auto overscroll-contain py-1 text-xs">
      {rows.map(({ commit, lane, passing, incoming, outgoing }) => (
        <li key={commit.sha} className="flex items-center gap-2 px-2" style={{ height: ROW_H }}>
          <svg
            width={width}
            height={ROW_H}
            fill="none"
            strokeWidth={1.5}
            aria-hidden="true"
            className="shrink-0"
          >
            {passing.map((l) => (
              <path key={`p${l}`} d={`M${laneX(l)} 0V${ROW_H}`} stroke={laneColor(l)} />
            ))}
            {incoming.map((l) => (
              <path
                key={`i${l}`}
                d={`M${laneX(l)} 0L${laneX(lane)} ${MID_Y}`}
                stroke={laneColor(l)}
              />
            ))}
            {outgoing.map((l) => (
              <path
                key={`o${l}`}
                d={`M${laneX(lane)} ${MID_Y}L${laneX(l)} ${ROW_H}`}
                stroke={laneColor(l)}
              />
            ))}
            <circle cx={laneX(lane)} cy={MID_Y} r={3.5} fill={laneColor(lane)} />
          </svg>
          {commit.refs.length > 0 ? (
            <span className="flex max-w-[50%] items-center gap-2 overflow-hidden">
              {commit.refs.map((ref) => (
                <span
                  key={ref}
                  className="max-w-40 shrink-0 truncate rounded-sm border border-border px-1 font-mono text-foreground"
                >
                  {ref}
                </span>
              ))}
            </span>
          ) : null}
          <span className="min-w-0 flex-1 truncate">{commit.subject}</span>
          <span className="shrink-0 font-mono text-muted-foreground">{commit.sha.slice(0, 7)}</span>
        </li>
      ))}
    </ol>
  );
}

export default function GitGraphPanel({ threadRef }: { threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const messages = useMessages();
  const config = useServerConfigs().get(threadRef.environmentId);
  const supported = config?.environment.capabilities.commitGraph === true;
  const thread = useQuietThreadShell(threadRef);
  const project = useProject(
    thread ? { environmentId: threadRef.environmentId, projectId: thread.projectId } : null,
  );
  const cwd = thread?.worktreePath ?? project?.workspaceRoot ?? null;
  const fileAccess = useFilesystemReadAccess(threadRef.environmentId, messages);
  const graph = useEnvironmentQuery(
    supported && cwd !== null && fileAccess.canReadFiles
      ? reviewEnvironment.commitGraph({ environmentId: threadRef.environmentId, input: { cwd } })
      : null,
    messages,
  );

  if (config !== undefined && !supported) {
    return (
      <GitGraphMessage
        title={gt`Update this environment's T3 Code server to view the Git graph.`}
      />
    );
  }
  if (!fileAccess.canReadFiles && !fileAccess.isPending) {
    return (
      <GitGraphMessage title={fileAccess.error ?? gt`This connection cannot read host files.`} />
    );
  }
  const data = graph.data;
  if (data === null) {
    return graph.error !== null ? (
      <GitGraphMessage title={graph.error} onRetry={graph.refresh} />
    ) : (
      <GitGraphMessage title={gt`Loading`} />
    );
  }
  if (!data.isRepo)
    return <GitGraphMessage title={gt`Not a Git repository`} onRetry={graph.refresh} />;
  if (data.commits.length === 0) {
    return <GitGraphMessage title={gt`No commits yet`} onRetry={graph.refresh} />;
  }

  const count = data.commits.length;
  return (
    <div className="flex h-full min-h-0 flex-col">
      <header className="flex items-center justify-between gap-2 border-b border-border px-2 py-1 text-xs text-muted-foreground">
        <span className="min-w-0 truncate">
          {graph.error ?? (data.truncated ? gt`Showing the latest ${{ count }} commits` : null)}
        </span>
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={gt`Refresh`}
          disabled={graph.isPending}
          onClick={graph.refresh}
        >
          <RefreshCwIcon aria-hidden />
        </Button>
      </header>
      <GitGraphRows commits={data.commits} />
    </div>
  );
}
