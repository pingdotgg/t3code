import type { ScopedThreadRef, VcsGraphCommit } from "@t3tools/contracts";
import { msg, T, useGT, useMessages } from "gt-react";
import { CopyIcon } from "lucide-react";

import { commitCopyTarget, copyActiveReference } from "~/lib/copyThreadReference";
import { useProject, useQuietThreadShell, useServerConfigs } from "~/state/entities";
import { useFilesystemReadAccess } from "~/state/filesystem";
import { useEnvironmentQuery } from "~/state/query";
import { reviewEnvironment } from "~/state/review";
import { Button, InlineButton } from "../ui/button";
import { RefreshIcon } from "../ui/refresh-icon";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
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
      <p role="status" className="break-words">
        {props.title}
      </p>
      {props.onRetry ? (
        <Button size="sm" variant="outline" onClick={props.onRetry}>
          <T>Try again</T>
        </Button>
      ) : null}
    </div>
  );
}

function GitGraphRows({ commits }: { commits: ReadonlyArray<VcsGraphCommit> }) {
  const gt = useGT();
  const messages = useMessages();
  const copyLabel = messages(msg("Copy commit SHA"));
  const { rows, maxLanes } = layoutGitGraph(commits);
  const width = maxLanes * LANE_W;
  return (
    <ol className="min-h-0 flex-1 overflow-auto overscroll-contain py-1 text-xs">
      {rows.map(({ commit, lane, passing, incoming, outgoing }) => {
        const shortSha = commit.sha.slice(0, 7);
        const refs = commit.refs.join(", ");
        const parents = commit.parents.map((sha) => sha.slice(0, 7)).join(", ");
        const parentLabel = parents ? gt`Parent commits: ${{ parents }}` : null;
        return (
          <SharedTooltipTrigger
            key={commit.sha}
            render={
              <li className="group flex items-center gap-2 px-2 [content-visibility:auto] [contain-intrinsic-block-size:28px] focus-within:bg-accent/50 hover:bg-accent/50" />
            }
            label={
              <div className="max-h-48 space-y-1 overflow-auto wrap-anywhere">
                <p>{commit.subject}</p>
                {refs ? <p className="font-mono">{refs}</p> : null}
                <p className="font-mono">{commit.sha}</p>
                {parentLabel ? <p>{parentLabel}</p> : null}
              </div>
            }
          >
            <svg
              width={width}
              height={ROW_H}
              viewBox={`0 0 ${width} ${ROW_H}`}
              preserveAspectRatio="none"
              fill="none"
              strokeWidth={1.5}
              aria-hidden="true"
              className="max-w-[35%] shrink-0 [&_path]:[vector-effect:non-scaling-stroke]"
            >
              {passing.map((l) => (
                <path key={`p${l}`} d={`M${laneX(l)} 0V${ROW_H}`} stroke={laneColor(l)} />
              ))}
              {incoming && !outgoing.includes(lane) ? (
                <path d={`M${laneX(lane)} 0V${MID_Y}`} stroke={laneColor(lane)} />
              ) : null}
              {outgoing.map((l) => (
                <path
                  key={`o${l}`}
                  d={`M${laneX(lane)} ${incoming && l === lane ? 0 : MID_Y}L${laneX(l)} ${ROW_H}`}
                  stroke={laneColor(l)}
                />
              ))}
              {outgoing.length === 0 && commit.parents.length > 0 ? (
                <path
                  d={`M${laneX(lane)} ${MID_Y}V${ROW_H}`}
                  stroke={laneColor(lane)}
                  strokeDasharray="2 2"
                />
              ) : null}
              <circle
                cx={laneX(lane)}
                cy={MID_Y}
                r={3.5}
                stroke={laneColor(lane)}
                fill={commit.parents.length > 1 ? "var(--background)" : laneColor(lane)}
              />
            </svg>
            <span className="flex min-w-0 flex-1 items-center gap-2">
              {refs ? (
                <span className="flex min-w-0 max-w-1/2 items-center gap-1 rounded-sm border border-border bg-muted/50 px-1 font-mono text-2xs">
                  <span className="truncate">{commit.refs[0]}</span>
                  {commit.refs.length > 1 ? (
                    <span className="shrink-0 text-muted-foreground">
                      +{commit.refs.length - 1}
                    </span>
                  ) : null}
                </span>
              ) : null}
              <span className="min-w-0 flex-1 truncate" dir="auto">
                {commit.subject}
              </span>
            </span>
            <InlineButton
              tone="muted"
              aria-label={`${copyLabel}: ${shortSha}`}
              aria-description={[commit.subject, refs, parentLabel].filter(Boolean).join(" · ")}
              onClick={() =>
                void copyActiveReference(commitCopyTarget(commit.sha, messages), {
                  notifySuccess: true,
                })
              }
            >
              <CopyIcon
                aria-hidden
                className="size-3 opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 pointer-coarse:opacity-100"
              />
              <code>{shortSha}</code>
            </InlineButton>
          </SharedTooltipTrigger>
        );
      })}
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
  if (!data?.commits.length) {
    if (graph.isPending || (!data && !graph.error)) return <GitGraphMessage title={gt`Loading`} />;
    return (
      <GitGraphMessage
        title={graph.error ?? (data?.isRepo ? gt`No commits yet` : gt`Not a Git repository`)}
        onRetry={graph.refresh}
      />
    );
  }

  const count = data.commits.length;
  const refreshLabel = graph.isPending ? gt`Refreshing…` : gt`Refresh`;
  return (
    <div className="flex h-full min-h-0 flex-col" aria-busy={graph.isPending}>
      <header className="flex items-center justify-between gap-2 border-b border-border px-2 py-1 text-xs text-muted-foreground">
        <span role="status" className="min-w-0 wrap-anywhere">
          {graph.error ?? (
            <>
              <T>Commits</T> · {count}
              {data.truncated ? "+" : null}
            </>
          )}
        </span>
        <SharedTooltipTrigger
          label={refreshLabel}
          render={
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={refreshLabel}
              disabled={graph.isPending}
              onClick={graph.refresh}
            />
          }
        >
          <RefreshIcon refreshing={graph.isPending} />
        </SharedTooltipTrigger>
      </header>
      <GitGraphRows commits={data.commits} />
    </div>
  );
}
