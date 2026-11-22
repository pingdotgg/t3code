import { useDebouncedValue } from "~/state/queries";
import { useAtomValue } from "@effect/atom-react";
import { AuthOrchestrationOperateScope, CommandId, type ScopedThreadRef } from "@t3tools/contracts";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { useRef, useState, type ReactNode } from "react";
import { Button } from "./ui/button";
import { DialogPanel, DialogFooter } from "./ui/dialog";
import { Input } from "./ui/input";
import { CommitRangePicker } from "./CommitRangePicker";
import { useEnvironmentQuery } from "~/state/query";
import { Textarea } from "./ui/textarea";
import { gitEnvironment } from "~/state/git";
import { useAtomCommand } from "~/state/use-atom-command";
import { randomUUID } from "~/lib/utils";
import { useEnvironmentScope } from "~/state/session";
import { stackedThreadToast, toastManager } from "./ui/toast";

export function CommitWorkflowForm(props: {
  readonly threadRef: ScopedThreadRef;
  readonly cwd: string;
  readonly hasChanges: boolean;
  readonly isDefaultRef: boolean;
  readonly createFeatureBranchOnMain?: boolean;
  readonly branch: string | null;
  readonly filePaths?: ReadonlyArray<string>;
  readonly fileSelection?: ReactNode;
  readonly controls?: ReactNode;
  readonly scope: "working_tree" | "branch";
  readonly onClose: () => void;
}) {
  const canStart = useAtomValue(
    gitEnvironment.startCommitWorkflow.permissionAtom(props.threadRef.environmentId),
  );
  const start = useAtomCommand(gitEnvironment.startCommitWorkflow, { reportFailure: false });
  const canOperateThread = useEnvironmentScope(
    props.threadRef.environmentId,
    AuthOrchestrationOperateScope,
  );
  const scope = props.scope;
  const [baseRef, setBaseRef] = useState("");
  const queriedBaseRef = useDebouncedValue(baseRef.trim(), 250);
  const [startCommit, setStartCommit] = useState("");
  const [endCommit, setEndCommit] = useState("");
  const range = useEnvironmentQuery(
    scope === "branch"
      ? gitEnvironment.rewriteableCommits({
          environmentId: props.threadRef.environmentId,
          input: { cwd: props.cwd, ...(queriedBaseRef ? { baseRef: queriedBaseRef } : {}) },
        })
      : null,
  );
  const commits = range.data?.commits ?? [];
  const startIndex = startCommit ? commits.findIndex((commit) => commit.sha === startCommit) : 0;
  const endIndex = endCommit
    ? commits.findIndex((commit) => commit.sha === endCommit)
    : commits.length - 1;
  const invalidRange =
    scope === "branch" &&
    (baseRef.trim() !== queriedBaseRef ||
      range.isPending ||
      range.error !== null ||
      commits.length === 0 ||
      startIndex < 0 ||
      endIndex < startIndex);

  const [instructions, setInstructions] = useState("");
  const submitted = useRef(false);
  const unavailable =
    scope === "working_tree"
      ? !props.hasChanges || props.filePaths?.length === 0
      : props.hasChanges || props.isDefaultRef || props.branch === null;

  const submit = (featureBranch = false) => {
    if (
      !canStart ||
      unavailable ||
      invalidRange ||
      submitted.current ||
      (featureBranch && (!canOperateThread || scope !== "working_tree"))
    )
      return;
    const payload = {
      threadId: props.threadRef.threadId,
      cwd: props.cwd,
      expectedBranch: props.branch,
      scope:
        scope === "branch"
          ? {
              type: startCommit || endCommit ? ("branch_range" as const) : ("branch" as const),
              ...(baseRef.trim() ? { baseRef: baseRef.trim() } : {}),
              ...(startCommit ? { startCommit } : {}),
              ...(endCommit ? { endCommit } : {}),
              ...(range.data ? { expectedHeadSha: range.data.headSha } : {}),
            }
          : {
              type: featureBranch
                ? ("working_tree_new_branch" as const)
                : ("working_tree" as const),
              ...(props.filePaths ? { filePaths: props.filePaths } : {}),
            },
      ...(instructions.trim() ? { instructions: instructions.trim() } : {}),
    };
    submitted.current = true;
    const completion = start({
      environmentId: props.threadRef.environmentId,
      input: { ...payload, commandId: CommandId.make(randomUUID()) },
    });
    props.onClose();
    void completion.then((result) => {
      if (result._tag === "Failure") {
        const cause = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Commit workflow failed",
            description: cause instanceof Error ? cause.message : "Could not split commits.",
            data: { threadRef: props.threadRef },
          }),
        );
        return;
      }
      toastManager.add({
        type: "info",
        title: "Commit workflow finished",
        description: result.value.summary.split("\n")[0],
        data: {
          threadRef: props.threadRef,
          expandableContent: (
            <pre className="whitespace-pre-wrap break-words text-sm">{result.value.summary}</pre>
          ),
          expandableLabels: { expand: "Show result", collapse: "Hide result" },
        },
      });
    });
  };

  return (
    <>
      <DialogPanel>
        {props.controls}
        <div className="space-y-4">
          <p className="text-sm">Branch: {props.branch ?? "(detached HEAD)"}</p>
          {scope === "working_tree" ? (
            props.fileSelection
          ) : range.data?.layerBase ? (
            <p className="text-xs text-muted-foreground">
              Current layer only · after {range.data.layerBase}
            </p>
          ) : range.data || baseRef ? (
            <label className="block space-y-2 text-sm">
              <span>Base branch (optional)</span>
              <Input
                value={baseRef}
                onChange={(event) => {
                  setBaseRef(event.target.value);
                  setStartCommit("");
                  setEndCommit("");
                }}
                placeholder="Repository default branch"
                maxLength={256}
              />
            </label>
          ) : null}
          {scope === "branch" && (
            <div className="space-y-3">
              {range.isPending ? (
                <p className="text-xs text-muted-foreground">Loading commits…</p>
              ) : range.error ? (
                <p className="text-xs text-destructive">{range.error}</p>
              ) : commits.length === 0 ? (
                <p className="text-xs text-muted-foreground">
                  No branch commits are available to regroup.
                </p>
              ) : (
                <CommitRangePicker
                  commits={commits}
                  startIndex={startIndex}
                  endIndex={endIndex}
                  onReset={() => {
                    setStartCommit("");
                    setEndCommit("");
                  }}
                  onRangeChange={(first, last) => {
                    setStartCommit(commits[first]?.sha ?? "");
                    setEndCommit(commits[last]?.sha ?? "");
                  }}
                />
              )}
            </div>
          )}
          {scope === "branch" &&
            (props.hasChanges || props.isDefaultRef || props.branch === null) && (
              <p className="text-sm text-warning">
                Use a feature branch with a clean working tree to rebuild existing commits.
              </p>
            )}
          {scope === "working_tree" && props.branch === null && (
            <p className="text-sm text-muted-foreground">
              Commits will be created on detached HEAD. Any paused rebase will stay paused.
            </p>
          )}
          {scope === "working_tree" && props.isDefaultRef && (
            <p className="text-sm text-warning">
              Choose the current branch to commit directly to the default branch.
            </p>
          )}
          <label className="block space-y-2 text-sm">
            <span>Grouping instructions (optional)</span>
            <Textarea
              value={instructions}
              onChange={(event) => setInstructions(event.target.value)}
              maxLength={10_000}
              placeholder="Independent helpers first, then core implementation and integration…"
            />
          </label>
          <p className="text-sm text-muted-foreground">
            The model groups changes and writes messages. T3 stages and commits them in this
            checkout, keeping a backup of the original history.{" "}
            {scope === "branch"
              ? "Commits before the selected range keep their IDs; later commits keep their contents and messages but receive new IDs."
              : ""}{" "}
            Nothing is pushed.
          </p>
        </div>
      </DialogPanel>
      <DialogFooter variant="bare">
        <Button variant="outline" size="sm" onClick={props.onClose}>
          Cancel
        </Button>
        {scope === "working_tree" && props.isDefaultRef ? (
          <Button
            variant="outline"
            size="sm"
            disabled={
              !canStart ||
              unavailable ||
              (!(props.createFeatureBranchOnMain ?? false) && !canOperateThread)
            }
            onClick={() => submit(!(props.createFeatureBranchOnMain ?? false))}
          >
            {(props.createFeatureBranchOnMain ?? false)
              ? "Commit on current branch"
              : "Create feature branch & commit"}
          </Button>
        ) : null}
        <Button
          size="sm"
          disabled={
            !canStart ||
            unavailable ||
            invalidRange ||
            (scope === "working_tree" &&
              props.isDefaultRef &&
              (props.createFeatureBranchOnMain ?? false) &&
              !canOperateThread)
          }
          onClick={() =>
            submit(
              scope === "working_tree" &&
                props.isDefaultRef &&
                (props.createFeatureBranchOnMain ?? false),
            )
          }
        >
          {scope === "branch" ? "Rebuild history" : "Create logical commits"}
        </Button>
      </DialogFooter>
    </>
  );
}
