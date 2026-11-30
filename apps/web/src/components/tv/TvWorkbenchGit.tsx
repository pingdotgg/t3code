import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  type GitStackedAction,
  type ProjectId,
  type ReviewBranchCommitsResult,
  type ScopedThreadRef,
  type VcsStatusResult,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { GitCommitHorizontalIcon, GitForkIcon } from "lucide-react";
import { useState } from "react";
import { cn, randomUUID } from "~/lib/utils";
import { useEnvironmentQuery, type EnvironmentQueryView } from "~/state/query";
import { revisionedQuery } from "~/state/revisionedQuery";
import { useEnvironmentScope } from "~/state/session";
import {
  useGitStackedAction,
  useSourceControlActionRunning,
  useVcsPullAction,
} from "~/state/sourceControlActions";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { vcsEnvironment } from "~/state/vcs";
import { TV_ACTION, TV_FIELD, TV_GLASS, TV_MUTED, TvButton, TvModal } from "./TvControls";
import { tvExternalUrl } from "./TvPage";
import { TvSelect } from "./TvSelect";
import { TvWorkbenchChangeList, type TvCheckoutTarget } from "./TvWorkbenchExplorer";
import type { TvWorkbenchLayout } from "./tvPreferences";

type WorkbenchGitAction = GitStackedAction | "pull" | "sync";

export function TvWorkbenchGit({
  layout,
  target,
  thread,
  projectId,
  status,
  commits,
  revision,
  onChanged,
  onOpenChange,
}: {
  layout: TvWorkbenchLayout;
  target: TvCheckoutTarget;
  thread: ScopedThreadRef;
  projectId: ProjectId;
  status: EnvironmentQueryView<VcsStatusResult | null>;
  commits: EnvironmentQueryView<ReviewBranchCommitsResult>;
  revision: string | null;
  onChanged: () => void;
  onOpenChange: (path: string) => void;
}) {
  const gt = useGT();
  const { environmentId, cwd } = target;
  const { data } = status;
  const isRepo = data?.isRepo === true;
  const currentRef = data?.refName ?? null;
  const refs = useEnvironmentQuery(
    isRepo
      ? revisionedQuery(
          vcsEnvironment.listRefs({ environmentId, input: { cwd, refKind: "local", limit: 100 } }),
          revision,
        )
      : null,
  );
  const canSwitch = useAtomValue(vcsEnvironment.switchRef.permissionAtom(environmentId));
  const switchRef = useAtomCommand(vcsEnvironment.switchRef, { reportFailure: false });
  const updateThread = useOrchestrationCommand(threadEnvironment.updateMetadata);
  const canUpdateThread = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const pull = useVcsPullAction(target);
  const git = useGitStackedAction(target);
  const running = useSourceControlActionRunning(target, ["pull", "runStackedAction"]);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [feedback, setFeedback] = useState<{ text: string; error: boolean } | null>(null);
  const [createdPr, setCreatedPr] = useState<{ branch: string | null; url: string } | null>(null);
  const [confirm, setConfirm] = useState<WorkbenchGitAction | null>(null);
  const disabled = busy || running;
  const availableRefs =
    refs.data?.refs.filter(
      ({ current: isCurrent, worktreePath }) => isCurrent || !worktreePath || worktreePath === cwd,
    ) ?? [];
  const options = availableRefs.map((ref) => ({ value: ref.name, label: ref.name }));
  const canPush = Boolean(
    currentRef && data && (data.hasUpstream || data.hasPrimaryRemote) && !data.behindCount,
  );
  const canPull = Boolean(currentRef && data?.hasUpstream);
  const canCommit = Boolean(data?.hasWorkingTreeChanges && message.trim());
  const openPr = data?.pr?.state === "open" ? tvExternalUrl(data.pr.url) : null;
  const prUrl = openPr ?? (createdPr?.branch === currentRef ? createdPr.url : null);

  async function checkout(refName: string) {
    if (!canSwitch || disabled || refName === currentRef) return;
    setBusy(true);
    setFeedback(null);
    const result = await switchRef({ environmentId, input: { cwd, refName } });
    if (result._tag === "Success") {
      if (canUpdateThread)
        await updateThread({
          environmentId,
          input: { threadId: thread.threadId, branch: result.value.refName ?? refName },
        });
      onChanged();
    } else if (result._tag === "Failure") {
      setFeedback({
        text:
          thrownErrorMessage(squashAtomCommandFailure(result)) ?? gt("Could not switch branches."),
        error: true,
      });
    }
    setBusy(false);
  }

  async function run(action: WorkbenchGitAction, confirmed = false) {
    if (
      disabled ||
      (action === "pull" ? !pull.isAllowed : !git.isAllowed) ||
      (action === "sync" && !pull.isAllowed)
    )
      return;
    if (
      !confirmed &&
      data?.isDefaultRef &&
      (action === "push" || action === "commit_push" || (action === "sync" && data.aheadCount > 0))
    ) {
      setConfirm(action);
      return;
    }
    setConfirm(null);
    setBusy(true);
    setFeedback(null);
    if (action === "pull" || action === "sync") {
      const pulled = await pull.run();
      if (pulled._tag !== "Success" || action === "pull" || !data?.aheadCount) {
        if (pulled._tag === "Failure")
          setFeedback({
            text: thrownErrorMessage(squashAtomCommandFailure(pulled)) ?? gt("Git action failed."),
            error: true,
          });
        if (pulled._tag === "Success") setFeedback({ text: gt("Pull completed."), error: false });
        setBusy(false);
        onChanged();
        return;
      }
    }
    const commit = action === "commit" || action === "commit_push";
    const result = await git.run({
      actionId: randomUUID(),
      action: action === "sync" ? "push" : action,
      projectId,
      threadId: thread.threadId,
      ...(commit ? { commitMessage: message.trim() } : {}),
    });
    if (result._tag === "Success") {
      if (commit && result.value.commit.status === "created") setMessage("");
      const url = tvExternalUrl(result.value.pr.url);
      if (url) setCreatedPr({ branch: currentRef, url });
      setFeedback({ text: gt("Git action completed."), error: false });
    } else if (result._tag === "Failure") {
      setFeedback({
        text: thrownErrorMessage(squashAtomCommandFailure(result)) ?? gt("Git action failed."),
        error: true,
      });
    }
    setBusy(false);
    onChanged();
  }

  return (
    <aside
      data-workbench-git
      className={cn(
        TV_GLASS,
        "flex min-h-0 min-w-0 flex-col gap-2 p-2",
        layout === "wide-split" && "col-span-2",
      )}
      aria-label={gt("Git actions")}
    >
      <h2 className="flex shrink-0 items-center gap-2 px-1 text-tv-small font-semibold text-(--silk-violet)">
        <GitForkIcon className="size-4" aria-hidden="true" /> <T>Git actions</T>
        {isRepo ? (
          <span
            aria-label={gt("Commits ahead and behind upstream")}
            className="font-mono text-tv-muted"
          >
            ↑{data.aheadCount} ↓{data.behindCount}
          </span>
        ) : null}
      </h2>
      {!isRepo ? (
        <p className={`p-2 text-tv-small ${TV_MUTED}`} role={status.error ? "alert" : "status"}>
          {status.error ??
            (status.isPending
              ? gt("Loading Git status…")
              : gt("This checkout is not a Git repository."))}
        </p>
      ) : (
        <div
          className={cn(
            "grid min-h-0 flex-1 content-start gap-2 overflow-auto p-1",
            layout === "wide-split" &&
              "grid-cols-[minmax(11rem,0.9fr)_minmax(9rem,0.8fr)_minmax(16rem,1.35fr)_minmax(8rem,0.75fr)]",
            layout === "split-deck" && "grid-cols-[minmax(10rem,0.9fr)_minmax(13rem,1.1fr)]",
          )}
        >
          <section className="grid min-w-0 content-start gap-1.5">
            <TvSelect
              className="min-h-9 w-full text-tv-small"
              label={gt("Switch branch")}
              value={currentRef}
              options={options}
              placeholder={currentRef ?? gt("No branch")}
              disabled={!canSwitch || disabled || options.length === 0}
              onValueChange={(branch) => void checkout(branch)}
            />
            {refs.error ? (
              <p role="alert" className="text-tv-small text-(--silk-rose)">
                {refs.error}
              </p>
            ) : null}
            {refs.data?.nextCursor != null ? (
              <p className={`text-tv-small ${TV_MUTED}`}>
                <T>Only the first 100 local branches are shown.</T>
              </p>
            ) : null}
            <div className="flex flex-wrap gap-1">
              <TvButton
                compact
                disabled={disabled || !canPull || !pull.isAllowed}
                onClick={() => void run("pull")}
              >
                <T>Pull</T>
              </TvButton>
              <TvButton
                compact
                disabled={disabled || !canPush || !git.isAllowed}
                onClick={() => void run("push")}
              >
                <T>Push</T>
              </TvButton>
              <TvButton
                compact
                disabled={disabled || !canPull || !pull.isAllowed || !git.isAllowed}
                onClick={() => void run("sync")}
              >
                <T>Sync</T>
              </TvButton>
            </div>
            {layout === "split-deck" ? (
              <TvWorkbenchGitChanges data={data} onOpen={onOpenChange} />
            ) : null}
          </section>
          {layout !== "split-deck" ? (
            <TvWorkbenchGitChanges data={data} onOpen={onOpenChange} />
          ) : null}
          <section className="grid min-w-0 content-start gap-1.5">
            <textarea
              rows={2}
              className={cn(
                TV_FIELD,
                "min-h-10 w-full resize-none text-tv-small",
                layout === "wide-split" && "h-10",
              )}
              aria-label={gt("Commit message")}
              placeholder={gt("Commit message")}
              maxLength={10_000}
              disabled={disabled || !git.isAllowed}
              value={message}
              onChange={(event) => setMessage(event.currentTarget.value)}
            />
            <div className="flex flex-wrap gap-1">
              <TvButton
                compact
                disabled={disabled || !canCommit || !git.isAllowed}
                onClick={() => void run("commit")}
              >
                <T>Commit</T>
              </TvButton>
              <TvButton
                compact
                silk
                disabled={disabled || !canCommit || !canPush || !git.isAllowed}
                onClick={() => void run("commit_push")}
              >
                <T>Commit &amp; push</T>
              </TvButton>
              {prUrl ? (
                <a
                  className={`${TV_ACTION} min-h-9 min-w-9 px-2.5 text-tv-small`}
                  href={prUrl}
                  target="_blank"
                  rel="noreferrer"
                >
                  <T>View PR</T>
                </a>
              ) : (
                <TvButton
                  compact
                  disabled={
                    disabled ||
                    !git.isAllowed ||
                    !canPush ||
                    data.isDefaultRef ||
                    (data.aheadOfDefaultCount ?? data.aheadCount) === 0
                  }
                  onClick={() => void run("create_pr")}
                >
                  <T>Create PR</T>
                </TvButton>
              )}
            </div>
            {feedback ? (
              <p
                role={feedback.error ? "alert" : "status"}
                className={cn(
                  "text-tv-small wrap-anywhere",
                  feedback.error ? "text-(--silk-rose)" : "text-(--silk-cyan)",
                )}
              >
                {feedback.text}
              </p>
            ) : null}
          </section>
          {layout !== "split-deck" ? <TvWorkbenchHistory commits={commits} /> : null}
        </div>
      )}
      {confirm !== null ? (
        <TvModal
          title={gt("Push to the default branch?")}
          open
          onOpenChange={(open) => {
            if (!open) setConfirm(null);
          }}
        >
          <div className="grid gap-3 p-4">
            <p>{gt("This will push directly to {branch}.", { branch: currentRef ?? "HEAD" })}</p>
            <div className="flex justify-end gap-2">
              <TvButton onClick={() => setConfirm(null)}>
                <T>Cancel</T>
              </TvButton>
              <TvButton silk onClick={() => void run(confirm, true)}>
                <T>Continue</T>
              </TvButton>
            </div>
          </div>
        </TvModal>
      ) : null}
    </aside>
  );
}

function TvWorkbenchGitChanges({
  data,
  onOpen,
}: {
  data: VcsStatusResult;
  onOpen: (path: string) => void;
}) {
  const files = data.workingTree.files;
  return (
    <section
      className="grid min-w-0 content-start gap-1"
      aria-label={useGT()("Working tree changes")}
    >
      <h3 className="text-tv-small font-semibold text-(--silk-violet)">
        <T>Working tree changes</T> <span className="font-mono">{files.length}</span>
      </h3>
      {files.length ? (
        <div className="max-h-32 overflow-auto p-0.5">
          <TvWorkbenchChangeList changes={files} active={null} onOpen={onOpen} />
        </div>
      ) : (
        <p className={`text-tv-small ${TV_MUTED}`}>
          <T>Working tree is clean.</T>
        </p>
      )}
      <p className={`text-xs ${TV_MUTED}`}>
        <T>Staged and unstaged changes are shown together. Commit includes all changes.</T>
      </p>
    </section>
  );
}

export function TvWorkbenchHistory({
  commits,
}: {
  commits: EnvironmentQueryView<ReviewBranchCommitsResult>;
}) {
  return (
    <section className="grid min-w-0 content-start gap-1 px-1">
      <h3 className="flex items-center gap-1.5 text-tv-small font-semibold text-(--silk-violet)">
        <GitCommitHorizontalIcon className="size-4 shrink-0" aria-hidden="true" />{" "}
        <T>Recent branch commits</T>
      </h3>
      {commits.data?.commits.length ? (
        <ul className="grid gap-1">
          {commits.data.commits.slice(0, 3).map((item) => (
            <li key={item.sha} className="flex min-w-0 gap-2 text-tv-small">
              <code className="shrink-0 text-(--silk-cyan)">{item.sha.slice(0, 7)}</code>
              <span className="truncate">{item.subject}</span>
            </li>
          ))}
        </ul>
      ) : (
        <p className={`text-tv-small ${TV_MUTED}`}>
          {commits.error ??
            (commits.isPending ? (
              <T>Loading commits…</T>
            ) : (
              <T>No commits ahead of the base branch.</T>
            ))}
        </p>
      )}
    </section>
  );
}
