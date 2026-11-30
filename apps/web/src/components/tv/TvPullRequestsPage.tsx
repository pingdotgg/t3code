import { useAtomValue } from "@effect/atom-react";
import { FileDiff } from "@pierre/diffs/react";
import { resolveChangeRequestLinkTarget } from "@t3tools/client-runtime/change-request-links";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  AuthSourceControlWriteScope,
  type PullRequestDiffResult,
  type PullRequestListInput,
  type PullRequestMergeMethod,
  type ScopedProjectRef,
} from "@t3tools/contracts";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { msg, T, useGT, useMessages } from "gt-react";
import { CloudDownloadIcon, CloudUploadIcon, GitBranchIcon, RefreshCwIcon } from "lucide-react";
import { useId, useState } from "react";
import {
  type EnvironmentPullRequestEntry,
  pullRequestEntryKey,
} from "~/components/pullRequest/pullRequestList.logic";
import {
  pullRequestPanelReference,
  usePullRequestDetail,
} from "~/components/pullRequest/usePullRequestDetail";
import {
  PULL_REQUEST_STATE_PRESENTATION,
  PullRequestGlyph,
} from "~/components/pullRequest/pullRequestIcons";
import { getRenderablePatch, resolveFileDiffPath } from "~/lib/diffRendering";
import { randomUUID } from "~/lib/utils";
import { useProjects } from "~/state/entities";
import { useEnvironments } from "~/state/environments";
import { pullRequestEnvironment, usePullRequestHostList } from "~/state/pullRequests";
import { usePaginatedBranches } from "~/state/queries";
import { useEnvironmentQuery, type EnvironmentQueryView } from "~/state/query";
import { useEnvironmentScope } from "~/state/session";
import { useGitStackedAction, useVcsPullAction } from "~/state/sourceControlActions";
import { useAtomCommand } from "~/state/use-atom-command";
import { vcsEnvironment } from "~/state/vcs";
import { TV_ACTION, TV_FIELD, TV_MUTED, TvButton, TvModal } from "./TvControls";
import { TvCard, TvChangeRow, TvEmpty, TvNoHost, TvPage, tvExternalUrl } from "./TvPage";
import { useTvPreferences } from "./tvPreferences";
import { TvSelect } from "./TvSelect";
import { TvPullRequestThreads } from "./TvPullRequestThreads";
import { ProjectFavicon } from "../ProjectFavicon";

const FILTERS = [
  { id: "all", label: msg("All"), input: { state: "all" } },
  {
    id: "review",
    label: msg("Awaiting review"),
    input: { state: "open", filters: { draft: "hide", review: "review-required" } },
  },
  {
    id: "approved",
    label: msg("Approved"),
    input: { state: "open", filters: { review: "approved" } },
  },
  { id: "draft", label: msg("Drafts"), input: { state: "open", filters: { draft: "only" } } },
] as const satisfies readonly {
  id: string;
  label: ReturnType<typeof msg>;
  input: PullRequestListInput;
}[];

const MERGE_METHODS = [
  { id: "merge", label: msg("Merge commit") },
  { id: "squash", label: msg("Squash and merge") },
  { id: "rebase", label: msg("Rebase and merge") },
  { id: "fast-forward", label: msg("Fast-forward") },
] as const;

export function TvPullRequestsPage({
  selectedUrl,
  selectedProject,
}: {
  selectedUrl?: string;
  selectedProject?: ScopedProjectRef;
}) {
  const gt = useGT();
  const projectSelectId = useId();
  const m = useMessages();
  const { environments, isReady } = useEnvironments();
  const projects = useProjects();
  const [filter, setFilter] = useState<(typeof FILTERS)[number]>(FILTERS[0]);
  const [projectKey, setProjectKey] = useState<string | null>(null);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [followLink, setFollowLink] = useState(true);
  const [{ preferredHost }] = useTvPreferences();
  const hosts = environments.filter((environment) => environment.entry.enabled);
  const projectIdFor = (project: EnvironmentProject) =>
    JSON.stringify([project.environmentId, project.id]);
  const projectsByKey = new Map(projects.map((project) => [projectIdFor(project), project]));
  const activeProject = projectKey === null ? null : (projectsByKey.get(projectKey) ?? null);
  const explicitUrl = followLink ? selectedUrl : undefined;
  const linkProject = explicitUrl ? selectedProject : undefined;
  const queryProject = activeProject ?? linkProject;
  const queryProjectId = activeProject?.id ?? linkProject?.projectId;
  const canRead = (id: EnvironmentPullRequestEntry["environmentId"]) =>
    hosts.some(
      (host) =>
        host.environmentId === id &&
        host.serverConfig?.environment.capabilities.pullRequests === true,
    );
  const targets = hosts.flatMap(({ environmentId }) =>
    canRead(environmentId) && (!queryProject || queryProject.environmentId === environmentId)
      ? [
          {
            environmentId,
            input: {
              ...filter.input,
              limit: 50,
              ...(queryProjectId ? { projectId: queryProjectId } : {}),
            },
          },
        ]
      : [],
  );
  const list = usePullRequestHostList(targets);
  const visibleRows = list.data?.entries ?? [];
  const explicitRow = visibleRows.find((row) => pullRequestEntryKey(row) === selectedKey);
  const selected = explicitUrl
    ? visibleRows.find(
        (row) =>
          row.url === explicitUrl &&
          (!linkProject ||
            (row.environmentId === linkProject.environmentId &&
              row.projectId === linkProject.projectId)),
      )
    : selectedKey === null
      ? visibleRows[0]
      : explicitRow;
  const direct =
    explicitUrl && !selected
      ? resolveChangeRequestLinkTarget({
          url: explicitUrl,
          projects: linkProject
            ? projects.filter(
                (project) =>
                  project.environmentId === linkProject.environmentId &&
                  project.id === linkProject.projectId,
              )
            : projects,
          configLoaded: canRead,
          primaryEnvironmentId: preferredHost,
          lendHostProject: true,
        })
      : null;
  const checkoutProject =
    activeProject ??
    (explicitRow
      ? projectsByKey.get(JSON.stringify([explicitRow.environmentId, explicitRow.projectId]))
      : linkProject
        ? projectsByKey.get(JSON.stringify([linkProject.environmentId, linkProject.projectId]))
        : undefined);
  const checkoutHost = hosts.find((host) => host.environmentId === checkoutProject?.environmentId);
  const listError = list.error?.message ?? list.data?.errors[0]?.message;

  return (
    <TvPage
      path="/tv/pull-requests"
      title={gt("Pull requests and branches")}
      description={gt("Review changes and manage the host checkout.")}
      actions={
        <TvButton onClick={() => list.refresh()} disabled={targets.length === 0}>
          <RefreshCwIcon className="size-5" aria-hidden="true" />
          <T>Refresh</T>
        </TvButton>
      }
    >
      {isReady && hosts.length === 0 ? (
        <TvNoHost />
      ) : (
        <>
          <TvCard className="flex shrink-0 flex-wrap items-center gap-2 py-2.5">
            <div className="flex min-w-0 items-center gap-2">
              <label htmlFor={projectSelectId} id={`${projectSelectId}-label`}>
                <T>Project</T>
              </label>
              <TvSelect
                id={projectSelectId}
                labelledBy={`${projectSelectId}-label`}
                value={activeProject ? projectIdFor(activeProject) : ""}
                options={[
                  { value: "", label: gt("All projects") },
                  ...projects.map((project) => ({
                    value: projectIdFor(project),
                    label: `${project.title} · ${hosts.find((host) => host.environmentId === project.environmentId)?.label ?? ""}`,
                  })),
                ]}
                onValueChange={(next) => {
                  setFollowLink(false);
                  setProjectKey(next || null);
                  setSelectedKey(null);
                }}
              />
            </div>
            {checkoutProject && checkoutHost ? (
              <TvBranchControls
                key={projectIdFor(checkoutProject)}
                project={checkoutProject}
                hostLabel={checkoutHost.label}
              />
            ) : null}
          </TvCard>
          <div className="grid min-h-0 flex-1 gap-3 lg:grid-cols-[minmax(17rem,0.82fr)_minmax(0,2fr)] lg:grid-rows-[minmax(0,1fr)]">
            <TvCard className="flex min-h-0 flex-col gap-3">
              <div
                role="group"
                aria-label={gt("Filter pull requests")}
                className="flex flex-wrap gap-2"
              >
                {FILTERS.map((entry) => (
                  <TvButton
                    key={entry.id}
                    compact
                    aria-pressed={filter.id === entry.id}
                    onClick={() => {
                      setFollowLink(false);
                      setFilter(entry);
                      setSelectedKey(null);
                    }}
                  >
                    {m(entry.label)}
                  </TvButton>
                ))}
              </div>
              {listError ? <TvEmpty retry={list.retry}>{listError}</TvEmpty> : null}
              <div className="flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto overscroll-contain">
                {visibleRows.length ? (
                  visibleRows.map((row) => {
                    const project = projectsByKey.get(
                      JSON.stringify([row.environmentId, row.projectId]),
                    );
                    return (
                      <TvChangeRow
                        key={pullRequestEntryKey(row)}
                        selected={row === selected}
                        onSelect={() => {
                          setFollowLink(false);
                          setSelectedKey(pullRequestEntryKey(row));
                        }}
                        details={`#${row.number} · ${row.repository}`}
                        projectIcon={
                          project ? (
                            <ProjectFavicon project={project} className="size-[18px]" />
                          ) : null
                        }
                        title={row.title}
                        status={m(
                          PULL_REQUEST_STATE_PRESENTATION[
                            row.isDraft && row.state === "open" ? "draft" : row.state
                          ].label,
                        )}
                      >
                        <span className="min-w-0 break-all">
                          {row.headBranch} → {row.baseBranch}
                        </span>
                        <span className="font-mono text-(--silk-green)">+{row.additions}</span>
                        <span className="font-mono text-(--silk-rose)">−{row.deletions}</span>
                      </TvChangeRow>
                    );
                  })
                ) : (
                  <TvEmpty
                    pending={
                      !isReady ||
                      list.isPending ||
                      hosts.some((host) => host.connection.phase === "connecting")
                    }
                  >
                    {targets.length === 0 ? (
                      <T>No host is reporting pull requests.</T>
                    ) : (
                      <T>No pull requests match this view.</T>
                    )}
                  </TvEmpty>
                )}
                {list.data?.truncated || Object.keys(list.data?.nextCursors ?? {}).length > 0 ? (
                  <p className={TV_MUTED}>
                    <T>Showing the first page. Choose a filter to narrow the list.</T>
                  </p>
                ) : null}
              </div>
            </TvCard>
            {selected ? (
              <TvPullRequestDetail
                key={pullRequestEntryKey(selected)}
                row={selected}
                environmentId={selected.environmentId}
                reference={pullRequestPanelReference(selected)}
                url={selected.url}
                refreshList={list.refresh}
              />
            ) : direct ? (
              <TvPullRequestDetail
                key={JSON.stringify([explicitUrl, direct.project.environmentId, direct.project.id])}
                row={null}
                environmentId={direct.project.environmentId}
                reference={pullRequestPanelReference({ ...direct, projectId: direct.project.id })}
                url={explicitUrl}
                refreshList={list.refresh}
              />
            ) : explicitUrl ? (
              <TvEmpty pending={!isReady || list.isPending}>
                <T>No project can open this pull request link.</T>
              </TvEmpty>
            ) : (
              <TvEmpty>
                <T>Select a pull request to review it.</T>
              </TvEmpty>
            )}
          </div>
        </>
      )}
    </TvPage>
  );
}

function TvBranchControls({
  project,
  hostLabel,
}: {
  project: EnvironmentProject;
  hostLabel: string;
}) {
  const gt = useGT();
  const { environmentId, workspaceRoot: cwd } = project;
  const target = { environmentId, cwd };
  const status = useEnvironmentQuery(vcsEnvironment.status({ environmentId, input: { cwd } }));
  const [picker, setPicker] = useState(false);
  const branches = usePaginatedBranches(picker ? target : { environmentId: null, cwd: null });
  const [branch, setBranch] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const canSwitch = useAtomValue(vcsEnvironment.switchRef.permissionAtom(environmentId));
  const canPull = useAtomValue(vcsEnvironment.pull.permissionAtom(environmentId));
  const canPush = useEnvironmentScope(environmentId, AuthSourceControlWriteScope);
  const switchRef = useAtomCommand(vcsEnvironment.switchRef, { reportFailure: false });
  const pull = useVcsPullAction(target);
  const push = useGitStackedAction(target);
  const hasBranch = !!status.data?.refName;

  async function run(action: "switch" | "pull" | "push") {
    if (
      busy ||
      (action === "switch" ? !canSwitch || !branch : action === "pull" ? !canPull : !canPush)
    )
      return;
    setBusy(true);
    setNotice(null);
    const result =
      action === "switch"
        ? await switchRef({ environmentId, input: { cwd, refName: branch } })
        : action === "pull"
          ? await pull.run()
          : await push.run({ action: "push", actionId: randomUUID() });
    setBusy(false);
    if (result._tag === "Success") {
      setPicker(false);
      setNotice(gt("Git action completed."));
    } else if (result._tag === "Failure")
      setNotice(gt("Git action failed. Check the host and checkout, then retry."));
  }

  return (
    <>
      <span className={`text-tv-small ${TV_MUTED}`}>
        {gt("Git checkout: {project} · {host}", { project: project.title, host: hostLabel })}
      </span>
      <span className="flex items-center gap-2 font-mono text-tv-small text-(--silk-violet)">
        <GitBranchIcon aria-hidden="true" className="size-5" />
        {status.data?.refName ?? gt("No branch")}
      </span>
      <TvButton
        compact
        disabled={!canSwitch || busy || status.data?.isRepo !== true}
        onClick={() => {
          setBranch("");
          setPicker(true);
        }}
      >
        <T>Switch branch</T>
      </TvButton>
      <TvButton compact disabled={!canPull || busy || !hasBranch} onClick={() => void run("pull")}>
        <CloudDownloadIcon className="size-5" aria-hidden="true" />
        <T>Pull</T>
      </TvButton>
      <TvButton compact disabled={!canPush || busy || !hasBranch} onClick={() => void run("push")}>
        <CloudUploadIcon className="size-5" aria-hidden="true" />
        <T>Push</T>
      </TvButton>
      {notice ? (
        <p role="status" className={TV_MUTED}>
          {notice}
        </p>
      ) : null}
      {picker ? (
        <TvModal
          title={gt("Switch branch")}
          open
          onOpenChange={(open) => {
            if (!busy) setPicker(open);
          }}
        >
          <div className="grid gap-3 p-5">
            <TvSelect
              label={gt("Branch")}
              value={branch || null}
              placeholder={gt("Choose a branch")}
              options={
                branches.data?.refs
                  .filter((ref) => ref.name !== status.data?.refName)
                  .map((ref) => ({ value: ref.name, label: ref.name })) ?? []
              }
              onValueChange={setBranch}
            />
            {branches.error ? <TvEmpty retry={branches.refresh}>{branches.error}</TvEmpty> : null}
            {branches.data?.nextCursor != null ? (
              <TvButton disabled={branches.isFetchingNextPage} onClick={branches.loadNext}>
                <T>Load more branches</T>
              </TvButton>
            ) : null}
            <TvButton
              silk
              disabled={!canSwitch || !branch || busy}
              onClick={() => void run("switch")}
            >
              <T>Switch branch</T>
            </TvButton>
            {notice ? <p role="status">{notice}</p> : null}
          </div>
        </TvModal>
      ) : null}
    </>
  );
}

function TvPullRequestDetail({
  row,
  environmentId,
  reference,
  url,
  refreshList,
}: {
  row: EnvironmentPullRequestEntry | null;
  environmentId: EnvironmentPullRequestEntry["environmentId"];
  reference: ReturnType<typeof pullRequestPanelReference>;
  url: string | undefined;
  refreshList: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const mergeMethodId = useId();
  const { detail, detailQuery, activityQuery, canWriteSourceControl } = usePullRequestDetail(
    environmentId,
    reference,
    row,
  );
  const commentAllowed = useAtomValue(pullRequestEnvironment.comment.permissionAtom(environmentId));
  const reviewAllowed = useAtomValue(
    pullRequestEnvironment.submitReview.permissionAtom(environmentId),
  );
  const actionAllowed = useAtomValue(
    pullRequestEnvironment.runAction.permissionAtom(environmentId),
  );
  const comment = useAtomCommand(pullRequestEnvironment.comment, { reportFailure: false });
  const review = useAtomCommand(pullRequestEnvironment.submitReview, { reportFailure: false });
  const runAction = useAtomCommand(pullRequestEnvironment.runAction, { reportFailure: false });
  const [draftPending, setDraftPending] = useState<"ready" | "draft" | null>(null);
  const [draftError, setDraftError] = useState<string | null>(null);
  const [modal, setModal] = useState<"comment" | "approve" | "merge" | null>(null);
  const [viewedHead, setViewedHead] = useState<string | undefined>();
  const [body, setBody] = useState("");
  const [method, setMethod] = useState<PullRequestMergeMethod | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [page, setPage] = useState<{ head: string | undefined; cursor: string | undefined }>();
  const head = detail?.headSha;
  const cursor = page?.head === head ? page?.cursor : undefined;
  const diff = useEnvironmentQuery(
    detail
      ? pullRequestEnvironment.diff({
          environmentId,
          input: {
            ...reference,
            ...(head ? { cacheHeadSha: head } : {}),
            ...(cursor ? { cursor } : {}),
          },
        })
      : null,
    m,
  );
  const diffHead = diff.isSuccess && diff.data !== null ? head : undefined;
  const methods = MERGE_METHODS.filter((entry) => detail?.mergeCapabilities[entry.id] === true);
  const selectedMethod = methods.find((entry) => entry.id === method)?.id ?? methods[0]?.id;
  const canComment = commentAllowed && detail?.viewerPermissions.comment === true;
  const canApprove =
    reviewAllowed && !!detail?.headSha && detail.viewerPermissions.verdicts.includes("approve");
  const canMerge =
    actionAllowed &&
    !!detail?.headSha &&
    detail.state === "open" &&
    !detail.isDraft &&
    detail.viewerPermissions.actions.includes("merge") &&
    !!selectedMethod;

  const draftAction = detail?.isDraft === true ? "ready" : "draft";
  const canToggleDraft =
    actionAllowed &&
    detail?.state === "open" &&
    detail.capabilities.actions.includes(draftAction) &&
    detail.viewerPermissions.actions.includes(draftAction);
  const shownDraftAction = draftPending ?? (canToggleDraft ? draftAction : null);

  async function toggleDraft() {
    if (!canToggleDraft || busy || draftPending || !canWriteSourceControl) return;
    setDraftPending(draftAction);
    setDraftError(null);
    const result = await runAction({ environmentId, input: { ...reference, action: draftAction } });
    setDraftPending(null);
    if (result._tag === "Success") {
      detailQuery.refresh();
      refreshList();
    } else {
      setDraftError(
        errorDisplayMessage(squashAtomCommandFailure(result), m) ??
          gt("The host could not update this pull request."),
      );
    }
  }

  const headChanged = modal !== null && modal !== "comment" && head !== viewedHead;
  const displayingViewedHead = viewedHead !== undefined && diffHead === viewedHead;
  const canConfirm =
    !busy &&
    !headChanged &&
    (modal === "comment"
      ? canComment && !!body.trim()
      : modal === "approve"
        ? canApprove && displayingViewedHead
        : modal === "merge" && canMerge && displayingViewedHead);

  function openAction(action: "comment" | "approve" | "merge") {
    if (action !== "comment" && !diffHead) return;
    setNotice(null);
    setViewedHead(diffHead);
    setModal(action);
  }

  async function submit() {
    if (!canConfirm || !modal || !canWriteSourceControl) return;
    setBusy(true);
    setNotice(null);
    const result =
      modal === "comment"
        ? await comment({ environmentId, input: { ...reference, body: body.trim() } })
        : modal === "approve"
          ? await review({
              environmentId,
              input: {
                ...reference,
                verdict: "approve",
                ...(viewedHead ? { expectedHeadSha: viewedHead } : {}),
                body: "",
                comments: [],
              },
            })
          : await runAction({
              environmentId,
              input: {
                ...reference,
                action: "merge",
                ...(viewedHead ? { expectedHeadSha: viewedHead } : {}),
                ...(selectedMethod ? { mergeMethod: selectedMethod } : {}),
              },
            });
    setBusy(false);
    if (result._tag === "Success") {
      setBody("");
      setModal(null);
      detailQuery.refresh();
      activityQuery.refresh();
      setNotice(gt("Pull request updated."));
    } else if (result._tag === "Failure")
      setNotice(gt("The host could not update this pull request."));
  }

  const checks = detail?.checks.filter((check) => !check.placeholder) ?? [];
  const failedCheck = checks.find(
    (check) =>
      (check.status === "failure" || check.status === "cancelled") && tvExternalUrl(check.url),
  );
  const failedUrl = tvExternalUrl(failedCheck?.url);
  const unresolved = detail?.reviewThreads.filter((thread) => !thread.isResolved).length ?? 0;
  const prUrl = tvExternalUrl(detail?.url ?? row?.url ?? url);
  const title =
    detail?.title ?? row?.title ?? gt("Pull request #{number}", { number: reference.number });
  const headBranch = detail?.headBranch ?? row?.headBranch;
  const baseBranch = detail?.baseBranch ?? row?.baseBranch;
  const author = detail?.author ?? row?.author;

  return (
    <TvCard className="flex min-h-0 flex-col gap-2">
      <div className="min-h-0 flex-1 space-y-2.5 overflow-y-auto overscroll-contain">
        <header className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1">
          <div className="min-w-48 flex-1 space-y-1 wrap-anywhere">
            <p className="font-mono text-tv-small text-(--silk-violet)">
              {reference.repository} #{reference.number}
            </p>
            <h2 className="text-tv-title font-semibold">{title}</h2>
            <p className={TV_MUTED}>
              {headBranch && baseBranch ? `${headBranch} → ${baseBranch}` : null}
              {author ? ` · ${author.name ?? author.login}` : null}
            </p>
          </div>
          {shownDraftAction ? (
            <TvButton
              silk={shownDraftAction === "ready"}
              aria-busy={draftPending !== null}
              disabled={busy || draftPending !== null}
              onClick={() => void toggleDraft()}
            >
              {draftPending ? (
                <T>Updating pull request…</T>
              ) : shownDraftAction === "ready" ? (
                <T>Mark ready for review</T>
              ) : (
                <T>Convert to draft</T>
              )}
            </TvButton>
          ) : null}
          {draftError ? (
            <p role="alert" className="w-full text-tv-small text-(--silk-rose)">
              {draftError}
            </p>
          ) : null}
        </header>
        {prUrl ? (
          <TvPullRequestThreads
            environmentId={environmentId}
            reference={reference}
            url={prUrl}
            title={title}
            fromList={row !== null}
          />
        ) : null}
        {detail ? (
          <>
            <div className="grid gap-2 sm:grid-cols-2">
              <TvCard className="space-y-1.5 p-2.5">
                <h3 className="font-semibold">
                  <T>CI checks</T>
                </h3>
                <p className="text-tv-small text-tv-muted">
                  {gt("{passed} of {total} passed", {
                    passed: checks.filter((check) => check.status === "success").length,
                    total: checks.length,
                  })}
                </p>
                <ul className="flex max-h-16 flex-wrap content-start gap-1 overflow-y-auto overscroll-contain">
                  {checks.slice(0, 8).map((check) => {
                    const url = tvExternalUrl(check.url);
                    return (
                      <li
                        key={JSON.stringify([check.name, check.url, check.description])}
                        className="max-w-full rounded-full bg-(--silk-surface-well) px-2 py-0.5 text-xs"
                      >
                        {url ? (
                          <a className="underline" href={url} target="_blank" rel="noreferrer">
                            {check.name}
                          </a>
                        ) : (
                          check.name
                        )}
                        {" · "}
                        {check.status === "success" ? (
                          <T>Passed</T>
                        ) : check.status === "failure" ? (
                          <T>Failed</T>
                        ) : (
                          check.status
                        )}
                      </li>
                    );
                  })}
                </ul>
              </TvCard>
              <TvCard className="space-y-1.5 p-2.5">
                <h3 className="font-semibold">
                  <T>Review and threads</T>
                </h3>
                <p className="text-tv-small text-tv-muted">
                  {gt("{reviews} reviewers · {threads} unresolved", {
                    reviews: detail.reviewers.length,
                    threads: unresolved,
                  })}
                </p>
                <div className="flex max-h-16 flex-wrap items-start gap-1 overflow-y-auto overscroll-contain text-xs">
                  <span className="rounded-full bg-(--silk-surface-well) px-2 py-0.5">
                    {detail.isDraft ? (
                      <T>Draft</T>
                    ) : row?.reviewDecision === "approved" ? (
                      <T>Approved</T>
                    ) : row?.reviewDecision === "changes-requested" ? (
                      <T>Changes requested</T>
                    ) : row?.reviewDecision === "review-required" ? (
                      <T>Awaiting review</T>
                    ) : null}
                  </span>
                  {activityQuery.error ? <p className={TV_MUTED}>{activityQuery.error}</p> : null}
                </div>
              </TvCard>
            </div>
            <TvPullRequestDiff
              key={JSON.stringify([head, cursor])}
              diff={diff}
              cursor={cursor}
              onPage={(next) => {
                setPage({ head, cursor: next });
              }}
            />
          </>
        ) : (
          <TvEmpty pending={detailQuery.isPending} retry={detailQuery.refresh}>
            {detailQuery.error ?? gt("Pull request details are unavailable.")}
          </TvEmpty>
        )}
      </div>
      <footer className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-(--silk-soft-edge) pt-2">
        {!modal && notice ? (
          <p role="status" className={TV_MUTED}>
            {notice}
          </p>
        ) : null}
        {failedUrl ? (
          <a
            className={`${TV_ACTION} min-h-9 text-tv-small`}
            href={failedUrl}
            target="_blank"
            rel="noreferrer"
            aria-description={failedCheck?.name}
          >
            <T>Open in browser</T>
          </a>
        ) : null}
        {prUrl ? (
          <a
            className={`${TV_ACTION} min-h-9 text-tv-small`}
            href={prUrl}
            target="_blank"
            rel="noreferrer"
          >
            <T>Open on host</T>
          </a>
        ) : null}
        <TvButton
          compact
          disabled={!canComment || busy || draftPending !== null}
          onClick={() => openAction("comment")}
        >
          <T>Submit comment</T>
        </TvButton>
        <TvButton
          compact
          disabled={!canApprove || !diffHead || busy || draftPending !== null}
          onClick={() => openAction("approve")}
        >
          <T>Approve PR</T>
        </TvButton>
        <TvButton
          silk
          compact
          disabled={!canMerge || !diffHead || busy || draftPending !== null}
          onClick={() => openAction("merge")}
        >
          <PullRequestGlyph.merged className="size-5" aria-hidden="true" />
          <T>Merge PR</T>
        </TvButton>
      </footer>
      {modal ? (
        <TvModal
          open
          title={
            modal === "merge"
              ? gt("Merge PR")
              : modal === "approve"
                ? gt("Approve PR")
                : gt("Submit comment")
          }
          onOpenChange={(open) => {
            if (!open && !busy) setModal(null);
          }}
        >
          <div className="grid gap-3 p-5">
            <p className={TV_MUTED}>
              #{reference.number} · {title}
            </p>
            {modal === "comment" ? (
              <textarea
                className={TV_FIELD}
                rows={4}
                maxLength={65536}
                aria-label={gt("Comment")}
                value={body}
                onChange={(event) => setBody(event.currentTarget.value)}
              />
            ) : null}
            {modal === "merge" ? (
              <div className="grid gap-2">
                <label htmlFor={mergeMethodId} id={`${mergeMethodId}-label`}>
                  <T>Merge method</T>
                </label>
                <TvSelect
                  id={mergeMethodId}
                  labelledBy={`${mergeMethodId}-label`}
                  value={selectedMethod ?? null}
                  options={methods.map((entry) => ({ value: entry.id, label: m(entry.label) }))}
                  onValueChange={setMethod}
                />
              </div>
            ) : null}
            {headChanged ? (
              <p role="alert">
                <T>The head commit changed. Close this dialog and review the new changes.</T>
              </p>
            ) : null}
            {notice ? <p role="alert">{notice}</p> : null}
            <TvButton silk disabled={!canConfirm} onClick={() => void submit()}>
              <T>Confirm</T>
            </TvButton>
          </div>
        </TvModal>
      ) : null}
    </TvCard>
  );
}

function TvPullRequestDiff({
  diff,
  cursor,
  onPage,
}: {
  diff: EnvironmentQueryView<PullRequestDiffResult>;
  cursor: string | undefined;
  onPage: (cursor: string | undefined) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const [selectedFile, setSelectedFile] = useState(0);
  const patch = getRenderablePatch(diff.data?.patch, "tv-pull-request", {}, m);
  const files = patch?.kind === "files" ? patch.files : [];
  const file = files[selectedFile] ?? files[0];
  return (
    <TvCard className="space-y-2 p-2.5">
      <header className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-semibold">
          <T>Changed files</T>
        </h3>
        {files.length > 0 ? (
          <TvSelect
            label={gt("Diff file")}
            className="text-tv-small"
            value={file ? files.indexOf(file) : null}
            options={files.map((entry, index) => ({
              value: index,
              label: resolveFileDiffPath(entry),
            }))}
            onValueChange={setSelectedFile}
          />
        ) : null}
      </header>
      {file ? (
        <div className="max-h-[42vh] overflow-auto rounded-xl [--diffs-font-size:var(--tv-font)] [--diffs-line-height:1.5]">
          <FileDiff
            fileDiff={file}
            options={{ themeType: "dark", diffStyle: "unified", disableFileHeader: true }}
          />
        </div>
      ) : patch?.kind === "raw" ? (
        <pre className="max-h-[42vh] overflow-auto whitespace-pre">{patch.text}</pre>
      ) : (
        <TvEmpty pending={diff.isPending} retry={diff.error ? diff.refresh : undefined}>
          {diff.error ?? gt("No text diff is available.")}
        </TvEmpty>
      )}
      {diff.data?.truncated ? (
        <p className={TV_MUTED}>
          <T>Some changes are too large to preview.</T>
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        {cursor ? (
          <TvButton onClick={() => onPage(undefined)}>
            <T>First diff page</T>
          </TvButton>
        ) : null}
        {diff.data?.nextCursor ? (
          <TvButton onClick={() => onPage(diff.data?.nextCursor ?? undefined)}>
            <T>Next diff page</T>
          </TvButton>
        ) : null}
      </div>
    </TvCard>
  );
}
