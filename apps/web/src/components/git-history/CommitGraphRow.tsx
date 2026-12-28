import type {
  GitHistoryCommit,
  GitHistoryMutationAction,
  GitHistoryMutationResult,
  GitHistoryRef,
  GitHistoryRepository,
} from "@t3tools/contracts";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { useGT, useMessages } from "gt-react";
import { clipboardNavigator } from "~/hooks/useCopyToClipboard";
import { useNowMinute } from "~/hooks/useNowMinute";
import { cn } from "~/lib/utils";
import { Menu, MenuItem, MenuItemLabel, MenuPopup, MenuSeparator } from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { toastManager } from "../ui/toast";
import type { GitDialogRequest } from "./BranchActionDialogs";
import { stripRefPrefix } from "./fileTreeModel";
import { formatGitCommitTimestamp, formatGitCommitTimestampTooltip } from "./gitTimestamp";
import { GRAPH_LANE_PALETTE, type GraphRow } from "./graph";
import type { LogPresentationSettings } from "./LogToolbar";

export const COMMIT_ROW_HEIGHT = 32;

export interface CommitContextState {
  readonly commit: GitHistoryCommit;
  readonly x: number;
  readonly y: number;
}

type RunMutationFn = (
  action: GitHistoryMutationAction,
  options?: { readonly silentError?: boolean; readonly successMessage?: string },
) => Promise<GitHistoryMutationResult | null>;

function CommitGraphSvg({ row }: { readonly row: GraphRow }) {
  const step = 12;
  const centerX = row.lane * step + 9;
  const midY = COMMIT_ROW_HEIGHT / 2;
  const laneStroke = GRAPH_LANE_PALETTE[row.laneColor % GRAPH_LANE_PALETTE.length]!;
  return (
    <svg
      width={Math.max(24, Math.min(row.lanes, 12) * step + 10)}
      height={COMMIT_ROW_HEIGHT}
      aria-hidden
      className="shrink-0"
    >
      {row.edges.map((edge, idx) => {
        const fromX = edge.from * step + 9;
        const toX = edge.to * step + 9;
        const startY = edge.from === row.lane ? midY : 0;
        const color = GRAPH_LANE_PALETTE[(row.edgeColors[idx] ?? 0) % GRAPH_LANE_PALETTE.length]!;
        const d =
          fromX === toX
            ? `M ${fromX} ${startY} V ${COMMIT_ROW_HEIGHT}`
            : `M ${fromX} ${startY} C ${fromX} ${midY + 6}, ${toX} ${midY + 4}, ${toX} ${COMMIT_ROW_HEIGHT}`;
        return (
          <path
            key={row.edgeKeys[idx]!}
            d={d}
            stroke={color}
            strokeWidth="1.75"
            strokeDasharray={edge.missing ? "3 3" : undefined}
            fill="none"
          />
        );
      })}
      <path d={`M ${centerX} 0 V ${midY}`} stroke={laneStroke} strokeWidth="1.75" />
      {row.isMerge ? (
        <circle
          cx={centerX}
          cy={midY}
          r={3.75}
          fill="var(--background)"
          stroke={laneStroke}
          strokeWidth="2"
        />
      ) : (
        <circle cx={centerX} cy={midY} r={3.5} fill={laneStroke} />
      )}
    </svg>
  );
}

export function CommitGraphRow(props: {
  readonly commit: GitHistoryCommit;
  readonly graph: GraphRow;
  readonly refs: readonly GitHistoryRef[];
  readonly isHead: boolean;
  readonly currentBranch: string | null;
  readonly selected: boolean;
  readonly presentation: LogPresentationSettings;
  readonly timestampFormat: TimestampFormat;
  readonly onSelect: (sha: string) => void;
  readonly onContextMenu: (x: number, y: number) => void;
}) {
  const messages = useMessages();
  const nowMinuteIso = useNowMinute();
  const { commit, presentation, timestampFormat } = props;
  const rawTimestamp =
    presentation.timeField === "authored" ? commit.authoredAt : commit.committedAt;
  const displayTime = formatGitCommitTimestamp(rawTimestamp, {
    timestampFormat,
    smartDate: presentation.smartDate,
    nowMs: Date.parse(nowMinuteIso),
    resolve: messages,
  });
  const tooltipLabel = formatGitCommitTimestampTooltip(commit, timestampFormat, messages);

  return (
    <button
      type="button"
      aria-pressed={props.selected}
      onClick={() => props.onSelect(commit.sha)}
      onContextMenu={(event) => {
        event.preventDefault();
        props.onSelect(commit.sha);
        props.onContextMenu(event.clientX, event.clientY);
      }}
      style={{ height: `${COMMIT_ROW_HEIGHT}px` }}
      className="flex w-full items-center gap-2 border-b border-border/35 px-2.5 text-left text-xs hover:bg-accent/70 focus-visible:outline-2 focus-visible:outline-ring aria-pressed:bg-accent"
    >
      <CommitGraphSvg row={props.graph} />
      <span className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden">
        <CommitRefBadges
          refs={props.refs}
          isHead={props.isHead}
          currentBranch={props.currentBranch}
        />
        <span className="truncate text-foreground">{commit.subject}</span>
      </span>
      <span className="w-24 shrink-0 truncate text-muted-foreground">{commit.author}</span>
      <SharedTooltipTrigger
        render={
          <time
            dateTime={rawTimestamp}
            className="shrink-0 font-mono text-2xs tabular-nums text-muted-foreground"
          />
        }
        label={<span className="whitespace-pre-line">{tooltipLabel}</span>}
      >
        {displayTime}
      </SharedTooltipTrigger>
    </button>
  );
}

function CommitRefBadges(props: {
  readonly refs: readonly GitHistoryRef[];
  readonly isHead: boolean;
  readonly currentBranch: string | null;
}) {
  if (props.refs.length === 0 && !props.isHead) return null;
  return (
    <span className="flex shrink-0 items-center gap-1">
      {props.isHead && props.currentBranch === null ? (
        <span className="rounded bg-warning/20 px-1.5 py-0.5 font-mono text-3xs font-semibold text-warning">
          HEAD
        </span>
      ) : null}
      {props.refs.slice(0, 3).map((ref) => {
        const short = stripRefPrefix(ref.name);
        const isCurrent = ref.kind === "local" && short === props.currentBranch;
        return (
          <span
            key={ref.name}
            className={cn(
              "max-w-32 truncate rounded px-1.5 py-0.5 text-3xs",
              isCurrent
                ? "bg-warning/20 font-semibold text-warning"
                : ref.kind === "local"
                  ? "bg-success/15 text-success"
                  : ref.kind === "remote"
                    ? "bg-info/15 text-info"
                    : "bg-muted text-muted-foreground",
            )}
          >
            {isCurrent ? `★ ${short}` : short}
          </span>
        );
      })}
      {props.refs.length > 3 ? (
        <span className="rounded bg-muted px-1 py-0.5 text-3xs text-muted-foreground">
          {`+${props.refs.length - 3}`}
        </span>
      ) : null}
    </span>
  );
}

export function CommitContextMenu(props: {
  readonly state: CommitContextState | null;
  readonly selectedSha: string | null;
  readonly selectedFullMessage: string | null;
  readonly repository: GitHistoryRepository;
  readonly canMutate: boolean;
  readonly pending: boolean;
  readonly onClose: () => void;
  readonly runMutation: RunMutationFn;
  readonly onOpenDialog: (request: GitDialogRequest) => void;
  readonly onCompareWithLocal: (sha: string) => void;
}) {
  const gt = useGT();
  const { state, canMutate, pending } = props;
  const anchor = state
    ? {
        getBoundingClientRect: () =>
          DOMRect.fromRect({ x: state.x, y: state.y, width: 0, height: 0 }),
      }
    : undefined;

  const copyText = (text: string, label: string) => {
    void clipboardNavigator().clipboard?.writeText(text);
    toastManager.add({ type: "success", title: label });
  };

  return (
    <Menu
      open={state !== null}
      onOpenChange={(open) => {
        if (!open) props.onClose();
      }}
    >
      {state ? (
        <MenuPopup anchor={anchor} align="start">
          <MenuItem onClick={() => copyText(state.commit.sha, gt("Copied commit revision number"))}>
            <MenuItemLabel>{gt("Copy Revision Number")}</MenuItemLabel>
          </MenuItem>
          <MenuItem onClick={() => copyText(state.commit.subject, gt("Copied commit subject"))}>
            <MenuItemLabel>{gt("Copy Subject")}</MenuItemLabel>
          </MenuItem>
          <MenuItem
            onClick={() => {
              const full =
                props.selectedSha === state.commit.sha && props.selectedFullMessage
                  ? props.selectedFullMessage
                  : state.commit.subject;
              copyText(full, gt("Copied commit message"));
            }}
          >
            <MenuItemLabel>{gt("Copy Commit Message")}</MenuItemLabel>
          </MenuItem>
          <MenuItem onClick={() => props.onCompareWithLocal(state.commit.sha)}>
            <MenuItemLabel>{gt("Compare with Local")}</MenuItemLabel>
          </MenuItem>

          {canMutate ? (
            <CommitMutationMenuItems
              commit={state.commit}
              currentBranch={props.repository.branch}
              pending={pending}
              runMutation={props.runMutation}
              onOpenDialog={props.onOpenDialog}
            />
          ) : null}
        </MenuPopup>
      ) : null}
    </Menu>
  );
}

function CommitMutationMenuItems(props: {
  readonly commit: GitHistoryCommit;
  readonly currentBranch: string | null;
  readonly pending: boolean;
  readonly runMutation: RunMutationFn;
  readonly onOpenDialog: (request: GitDialogRequest) => void;
}) {
  const gt = useGT();
  const { commit, pending } = props;
  return (
    <>
      <MenuSeparator />
      <MenuItem
        disabled={pending}
        onClick={() =>
          props.onOpenDialog({
            kind: "checkoutDetached",
            sha: commit.sha,
            subject: commit.subject,
          })
        }
      >
        <MenuItemLabel>{gt("Checkout Revision…")}</MenuItemLabel>
      </MenuItem>
      <MenuItem
        disabled={pending}
        onClick={() =>
          props.onOpenDialog({
            kind: "createBranch",
            startPoint: commit.sha,
            startLabel: commit.sha.slice(0, 8),
          })
        }
      >
        <MenuItemLabel>{gt("New Branch…")}</MenuItemLabel>
      </MenuItem>
      <MenuItem
        disabled={pending}
        onClick={() => props.onOpenDialog({ kind: "createTag", revision: commit.sha })}
      >
        <MenuItemLabel>{gt("New Tag…")}</MenuItemLabel>
      </MenuItem>
      <MenuSeparator />
      <MenuItem
        disabled={pending}
        onClick={() => void props.runMutation({ kind: "cherryPick", revision: commit.sha })}
      >
        <MenuItemLabel>{gt("Cherry-Pick")}</MenuItemLabel>
      </MenuItem>
      <MenuItem
        disabled={pending}
        onClick={() => void props.runMutation({ kind: "revert", revision: commit.sha })}
      >
        <MenuItemLabel>{gt("Revert Commit")}</MenuItemLabel>
      </MenuItem>
      <MenuItem
        disabled={pending}
        onClick={() =>
          props.onOpenDialog({
            kind: "resetBranch",
            sha: commit.sha,
            subject: commit.subject,
            currentBranch: props.currentBranch,
          })
        }
      >
        <MenuItemLabel>{gt("Reset Current Branch to Here…")}</MenuItemLabel>
      </MenuItem>
    </>
  );
}
