import type {
  EnvironmentId,
  LabServantAction,
  LabServantCommit,
  LabServantFileChange,
} from "@t3tools/contracts";
import {
  ArrowRightLeftIcon,
  DownloadIcon,
  GitBranchIcon,
  GitCommitHorizontalIcon,
  RefreshCwIcon,
  Undo2Icon,
} from "lucide-react";
import { msg, T, useGT, useMessages } from "gt-react";
import { type ComponentType, useEffect, useEffectEvent, useState } from "react";

import { cn } from "../../../lib/utils";
import { PullRequestGlyph } from "../../pullRequest/pullRequestIcons";
import { RelativeTime } from "../../RelativeTime";
import { LaunchButton } from "../LabServantBrowserActions";
import {
  type LabServantGitMenuId,
  labservantGitState,
  type LabServantTargetView,
} from "./labservantEnvironment.logic";
import type { LabServantDialog } from "./LabServantDialogs";
import { useLabServantRead } from "./useLabServantCommands";

const GIT_ITEMS: ReadonlyArray<{
  readonly id: LabServantGitMenuId;
  readonly label: string;
  readonly icon: ComponentType<{ className?: string }>;
}> = [
  { id: "fetch", label: msg("Fetch"), icon: RefreshCwIcon },
  { id: "pull", label: msg("Pull"), icon: DownloadIcon },
  { id: "merge-master", label: msg("Merge master"), icon: PullRequestGlyph.merged },
  { id: "switch", label: msg("Switch branch…"), icon: ArrowRightLeftIcon },
  { id: "checkout", label: msg("Check out…"), icon: GitCommitHorizontalIcon },
  { id: "master", label: msg("Back to master"), icon: Undo2Icon },
];

const STATUS_CLASS: Record<string, string> = {
  M: "text-warning-foreground",
  A: "text-success-foreground",
  D: "text-destructive-foreground",
  R: "text-info-foreground",
  U: "text-destructive-foreground",
};

/** The checkout's branch, comparison with master, inline Git actions, uncommitted changes and recent commits. */
export function LabServantGitSection(props: {
  readonly environmentId: EnvironmentId;
  readonly view: LabServantTargetView;
  readonly canAct: boolean;
  readonly act: (action: LabServantAction) => void;
  readonly openDialog: (dialog: LabServantDialog) => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const { view } = props;
  const git = view.git;
  const environmentId = view.environment?.id;
  const { canRead, read } = useLabServantRead(props.environmentId, true);
  const [details, setDetails] = useState<{
    readonly revision: string;
    readonly commits: ReadonlyArray<LabServantCommit>;
    readonly changes: ReadonlyArray<LabServantFileChange>;
  } | null>(null);
  const fetchDetails = useEffectEvent((target: string) => read({ _tag: "gitDetails", target }));
  // The checkout's head and change count move with commits and edits; reread then.
  const revision = `${git?.head ?? ""}:${git?.changedFiles ?? 0}`;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- rereads Git details from the server when the checkout's head or changes move
  useEffect(() => {
    if (!canRead) return;
    let active = true;
    void fetchDetails(view.target).then((result) => {
      if (active)
        setDetails({ revision, commits: result?.commits ?? [], changes: result?.changes ?? [] });
    });
    return () => {
      active = false;
    };
  }, [canRead, view.target, revision]);

  const comparison =
    git === undefined
      ? gt("Checking Git…")
      : git.error !== undefined
        ? git.error
        : git.ahead === null || git.behind === null
          ? gt("Not compared with master yet")
          : gt("{ahead} ahead · {behind} behind master", { ahead: git.ahead, behind: git.behind });
  const upstream =
    git?.upstream === undefined
      ? null
      : gt("{ahead} to push · {behind} to pull", {
          ahead: git.upstream.ahead,
          behind: git.upstream.behind,
        });

  const offMaster = git !== undefined && git.branch !== "master";
  const visibleActions = GIT_ITEMS.filter(({ id }) => {
    if (id === "merge-master") return offMaster;
    if (id === "master") return offMaster || view.environment?.pendingReturn !== undefined;
    return true;
  });
  const runGitAction = (id: LabServantGitMenuId) => {
    if (environmentId === undefined) return;
    if (id === "switch" || id === "checkout") props.openDialog({ kind: "git", op: id });
    else props.act({ _tag: "git", environmentId, op: id });
  };

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-2.5 rounded-lg border bg-card/30 p-3">
        <div className="flex items-start gap-2">
          <GitBranchIcon className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="truncate font-mono text-xs font-medium">
              {git?.branch ?? (git ? gt("Detached at {head}", { head: git.head.slice(0, 8) }) : "")}
            </span>
            <span
              className={cn(
                "text-2xs",
                git?.error !== undefined ? "text-destructive-foreground" : "text-muted-foreground",
              )}
            >
              {upstream === null ? comparison : `${comparison} · ${upstream}`}
            </span>
            {view.environment?.pendingReturn !== undefined ? (
              <span className="text-2xs text-warning-foreground">
                <T>A return to master didn't finish. Run Back to master to finish it.</T>
              </span>
            ) : null}
          </div>
        </div>
        {environmentId !== undefined ? (
          <div className="flex flex-wrap gap-1.5">
            {visibleActions.map(({ id, label, icon: Icon }) => (
              <LaunchButton
                key={id}
                size="xs"
                variant="outline"
                state={labservantGitState(id, view, props.canAct)}
                onClick={() => runGitAction(id)}
              >
                <Icon />
                {resolve(label)}
              </LaunchButton>
            ))}
          </div>
        ) : null}
      </div>
      <div className="flex flex-col gap-1">
        <h3 className="text-2xs font-medium tracking-wider text-muted-foreground uppercase">
          {details !== null && details.changes.length > 0
            ? gt("Uncommitted changes · {count}", { count: details.changes.length })
            : gt("Uncommitted changes")}
        </h3>
        {details === null ? (
          <p className="text-2xs text-muted-foreground">
            {canRead ? gt("Loading…") : gt("This connection can't read the checkout.")}
          </p>
        ) : details.changes.length === 0 ? (
          <p className="text-2xs text-muted-foreground">
            <T>Working tree is clean</T>
          </p>
        ) : (
          <ul className="max-h-48 overflow-y-auto rounded-lg border bg-card/30 px-2.5 py-1.5 font-mono text-2xs">
            {details.changes.map((change) => (
              <li key={change.path} className="flex items-center gap-2 py-0.5">
                <span
                  className={cn(
                    "w-4 shrink-0 font-semibold",
                    STATUS_CLASS[change.status.charAt(0)] ?? "text-muted-foreground",
                  )}
                >
                  {change.status}
                </span>
                <span className="min-w-0 truncate">{change.path}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
      <div className="flex flex-col gap-1">
        <h3 className="text-2xs font-medium tracking-wider text-muted-foreground uppercase">
          <T>Recent commits</T>
        </h3>
        {details !== null && details.commits.length > 0 ? (
          <ul className="flex flex-col">
            {details.commits.map((commit) => (
              <li
                key={commit.hash}
                className="flex flex-col rounded-md px-2 py-1 hover:bg-accent/60"
              >
                <span className="truncate text-xs">{commit.subject}</span>
                <span className="truncate text-2xs text-muted-foreground">
                  <span className="font-mono">{commit.hash.slice(0, 8)}</span> · {commit.author} ·{" "}
                  <RelativeTime timestamp={commit.date} />
                </span>
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    </div>
  );
}
