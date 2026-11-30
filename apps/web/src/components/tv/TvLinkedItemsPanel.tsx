import { Link } from "@tanstack/react-router";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  pullRequestLinkProject,
  resolveLinkPullRequestInput,
} from "@t3tools/client-runtime/pull-request-link-input";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import { settlePromise, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { canStartThreadPullRequestWatch } from "@t3tools/client-runtime/thread-pull-request-compatibility";
import {
  pullRequestListLines,
  resolveThreadPullRequestChains,
  threadPullRequestKeyOf,
} from "@t3tools/client-runtime/thread-pull-requests";
import {
  AuthOrchestrationOperateScope,
  threadIssueKeyOf,
  type ScopedThreadRef,
  type ThreadIssueLink,
  type ThreadPullRequestLink,
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { EyeIcon, LinkIcon, PlusIcon } from "lucide-react";
import { useState } from "react";
import { usePullRequestLinking } from "~/hooks/usePullRequestLinking";
import { useEnvironment } from "~/state/environments";
import { useLinkedIssueDetail } from "~/state/issues";
import { usePullRequestHostList } from "~/state/pullRequests";
import { useEnvironmentScope } from "~/state/session";
import { threadEnvironment } from "~/state/threads";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { issueStatePresentation } from "../issue/issuePresentation";
import { PullRequestRowGlyph } from "../pullRequest/PullRequestListRow";
import {
  PullRequestDiffStat,
  pullRequestChecksStatePresentation,
  reviewDecisionPresentation,
} from "../pullRequest/pullRequestPresentation";
import { TV_ACTION, TV_FIELD, TV_MUTED, TvButton, TvModal } from "./TvControls";
import { TvCard, TvEmpty } from "./TvPage";
import { TvSelect } from "./TvSelect";

const PILL =
  "inline-flex max-w-full items-center gap-1 rounded-full bg-(--silk-surface-well) px-2 py-1 text-tv-small";

export function TvLinkedItemsPanel({
  thread,
  project,
  shell,
  links,
}: {
  thread: ScopedThreadRef;
  project: EnvironmentProject;
  shell: EnvironmentThreadShell;
  links: readonly ThreadPullRequestLink[];
}) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId, threadId } = thread;
  const capabilities = useEnvironment(environmentId)?.serverConfig?.environment.capabilities;
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const watch = useOrchestrationCommand(threadEnvironment.watchPullRequest);
  const unlink = useOrchestrationCommand(threadEnvironment.unlinkPullRequest);
  const [linkOpen, setLinkOpen] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const canStartWatch = canStartThreadPullRequestWatch(shell);
  const lines = pullRequestListLines(resolveThreadPullRequestChains(links));
  const issues = shell.issues ?? [];

  async function change(link: ThreadPullRequestLink, operation: "watch" | "unlink") {
    if (busy !== null || !canOperate) return;
    const key = threadPullRequestKeyOf(link);
    const input = { threadId, host: link.host, repository: link.repository, number: link.number };
    setBusy(key);
    if (operation === "watch")
      await watch({ environmentId, input: { ...input, watching: link.watch === undefined } });
    else await unlink({ environmentId, input });
    setBusy(null);
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto overscroll-contain p-3">
      <TvButton silk disabled={!canOperate || !capabilities} onClick={() => setLinkOpen(true)}>
        <PlusIcon className="size-5" aria-hidden="true" /> <T>Link pull request</T>
      </TvButton>
      {lines.length === 0 && issues.length === 0 ? (
        <p className={`${TV_MUTED} py-4 text-center`}>
          <T>No linked items yet.</T>
        </p>
      ) : null}
      {lines.length > 0 ? (
        <section className="space-y-2" aria-label={gt("Pull requests")}>
          <h3 className="font-semibold">
            <T>Pull requests</T>
          </h3>
          {lines.map(({ link, depth }) => {
            const key = threadPullRequestKeyOf(link);
            const snapshot = link.snapshot;
            const watching = link.watch !== undefined;
            const checks = snapshot?.checksState
              ? pullRequestChecksStatePresentation(snapshot.checksState, m)
              : null;
            const review = snapshot?.reviewDecision
              ? reviewDecisionPresentation(snapshot.reviewDecision)
              : null;
            const disabled = !canOperate || busy !== null;
            return (
              <div key={key} style={{ marginInlineStart: `${Math.min(depth, 3) * 0.5}rem` }}>
                <TvCard className="space-y-2 break-words">
                  <p className="flex items-start gap-2 font-semibold">
                    {snapshot ? (
                      <PullRequestRowGlyph state={snapshot.state} isDraft={snapshot.isDraft} />
                    ) : (
                      <LinkIcon className="size-4 shrink-0" aria-hidden="true" />
                    )}
                    <span>
                      #{link.number} · {snapshot?.title ?? link.repository}
                    </span>
                  </p>
                  {snapshot ? (
                    <p className={`${TV_MUTED} font-mono text-tv-small break-all`}>
                      {snapshot.headBranch} → {snapshot.baseBranch}
                    </p>
                  ) : null}
                  <div className="flex flex-wrap items-center gap-1">
                    {checks ? (
                      <span className={PILL}>
                        <checks.Icon
                          aria-hidden="true"
                          className={`size-4 shrink-0 ${checks.toneClassName}`}
                        />
                        {checks.label}
                      </span>
                    ) : null}
                    {review ? (
                      <span className={PILL}>
                        <review.Icon
                          aria-hidden="true"
                          className={`size-4 shrink-0 ${review.toneClassName}`}
                        />
                        {m(review.label)}
                      </span>
                    ) : null}
                    {snapshot?.additions !== undefined && snapshot.deletions !== undefined ? (
                      <PullRequestDiffStat
                        additions={snapshot.additions}
                        deletions={snapshot.deletions}
                      />
                    ) : null}
                    {watching ? (
                      <span className={PILL}>
                        <EyeIcon className="size-4" aria-hidden="true" />
                        <T>Watching</T>
                      </span>
                    ) : null}
                  </div>
                  <div className="flex flex-wrap gap-1">
                    <Link
                      to="/tv/pull-requests"
                      search={{ selectedUrl: link.url, environmentId, projectId: project.id }}
                      className={`${TV_ACTION} min-h-11 text-tv-small`}
                    >
                      <T>View PR</T>
                    </Link>
                    {capabilities?.threadPullRequestWatch &&
                    (watching ||
                      (canStartWatch && (snapshot === null || snapshot.state === "open"))) ? (
                      <TvButton
                        className="min-h-11 text-tv-small"
                        disabled={disabled}
                        onClick={() => void change(link, "watch")}
                      >
                        {watching ? <T>Stop watching</T> : <T>Watch for changes</T>}
                      </TvButton>
                    ) : null}
                    <TvButton
                      className="min-h-11 text-tv-small"
                      disabled={disabled}
                      onClick={() => void change(link, "unlink")}
                    >
                      <T>Unlink</T>
                    </TvButton>
                  </div>
                </TvCard>
              </div>
            );
          })}
        </section>
      ) : null}
      {issues.length > 0 ? (
        <section className="space-y-2" aria-label={gt("Linked issues")}>
          <h3 className="font-semibold">
            <T>Linked issues</T>
          </h3>
          {issues.map((link) => (
            <TvLinkedIssue
              key={threadIssueKeyOf(link)}
              thread={thread}
              link={link}
              canOperate={canOperate}
            />
          ))}
        </section>
      ) : null}
      {linkOpen ? (
        <TvLinkPullRequest
          thread={thread}
          project={project}
          canOperate={canOperate}
          onClose={() => setLinkOpen(false)}
        />
      ) : null}
    </div>
  );
}

function TvLinkedIssue({
  thread,
  link,
  canOperate,
}: {
  thread: ScopedThreadRef;
  link: ThreadIssueLink;
  canOperate: boolean;
}) {
  const { environmentId, threadId } = thread;
  const detail = useLinkedIssueDetail(environmentId, link, "linked-items");
  const unlink = useOrchestrationCommand(threadEnvironment.unlinkIssue);
  const [busy, setBusy] = useState(false);
  const { projectId, tracker, host, scope, key } = link;
  const state = detail ? issueStatePresentation(detail.state) : null;
  return (
    <TvCard className="space-y-2">
      <p className="font-semibold wrap-anywhere">
        {link.displayKey} · {detail?.title ?? link.title}
      </p>
      {state ? (
        <p className={`${PILL} ${state.toneClassName}`}>
          <state.Icon className="size-4" aria-hidden="true" />
          {state.label}
        </p>
      ) : null}
      <div className="flex flex-wrap gap-1">
        <Link
          to="/tv/issues"
          search={{ environmentId, issue: { projectId, tracker, host, scope, key } }}
          className={`${TV_ACTION} min-h-11 text-tv-small`}
        >
          <T>Open issue</T>
        </Link>
        <TvButton
          className="min-h-11 text-tv-small"
          disabled={!canOperate || busy}
          onClick={async () => {
            setBusy(true);
            await unlink({ environmentId, input: { threadId, tracker, host, scope, key } });
            setBusy(false);
          }}
        >
          <T>Unlink</T>
        </TvButton>
      </div>
    </TvCard>
  );
}

function TvLinkPullRequest({
  thread,
  project,
  canOperate,
  onClose,
}: {
  thread: ScopedThreadRef;
  project: EnvironmentProject;
  canOperate: boolean;
  onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const [reference, setReference] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const linking = usePullRequestLinking(thread.environmentId);
  const list = usePullRequestHostList([
    {
      environmentId: thread.environmentId,
      input: { projectId: project.id, state: "open", limit: 50 },
    },
  ]);
  const entries = (list.data?.entries ?? []).filter(
    (entry) => entry.projectId === project.id && entry.environmentId === thread.environmentId,
  );
  const resolved = resolveLinkPullRequestInput({
    reference,
    project: pullRequestLinkProject(project.repositoryIdentity),
    hasProject: (ref) => linking.canLink(ref.url),
  });

  async function submit() {
    if (!canOperate || busy || !resolved || "error" in resolved) return;
    setBusy(true);
    setError(null);
    const result = await settlePromise(() => linking.changeLink(thread, resolved.link.url, true));
    if (result._tag === "Success") onClose();
    else {
      setBusy(false);
      setError(
        thrownErrorMessage(squashAtomCommandFailure(result), m) ??
          gt("Could not link the pull request."),
      );
    }
  }

  return (
    <TvModal
      title={gt("Link pull request")}
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <form
        className="grid min-h-0 gap-3 overflow-y-auto p-4"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <TvSelect
          label={gt("Choose an open pull request")}
          placeholder={gt("Choose an open pull request")}
          options={entries.map((entry) => ({
            value: entry.url,
            label: `#${entry.number} · ${entry.title}`,
          }))}
          value={entries.some((entry) => entry.url === reference) ? reference : null}
          disabled={busy || entries.length === 0}
          onValueChange={setReference}
        />
        {list.error ? <TvEmpty retry={list.retry}>{list.error.message}</TvEmpty> : null}
        <input
          type="text"
          inputMode="url"
          className={TV_FIELD}
          aria-label={gt("Pull request URL or #42")}
          placeholder={gt("Pull request URL or #42")}
          value={reference}
          readOnly={busy}
          maxLength={4096}
          onChange={(event) => {
            setReference(event.currentTarget.value);
            setError(null);
          }}
        />
        {error || (resolved && "error" in resolved) ? (
          <p role="alert">{error ?? (resolved && "error" in resolved ? resolved.error : null)}</p>
        ) : null}
        <TvButton
          silk
          type="submit"
          disabled={!canOperate || busy || !resolved || "error" in resolved}
        >
          <T>Link pull request</T>
        </TvButton>
      </form>
    </TvModal>
  );
}
