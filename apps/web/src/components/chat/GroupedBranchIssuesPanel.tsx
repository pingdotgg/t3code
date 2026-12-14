import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  branchIssuePlaceholder,
  CommandId,
  isMeituanServiceEnabled,
  parseBranchIssueUrl,
  type BranchIssue,
  type EnvironmentId,
  type Issue,
  type IssueSource,
  type ProjectId,
  type ThreadId,
  type WorkItemSummary,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import {
  ChevronDownIcon,
  ExternalLinkIcon,
  GitBranchIcon,
  Link2Icon,
  PlusIcon,
  RefreshCwIcon,
  UnlinkIcon,
} from "lucide-react";
import { useContext, useState, type ReactNode } from "react";
import * as Schema from "effect/Schema";
import { cn, randomUUID } from "~/lib/utils";
import { isSensitiveBranchName } from "~/privacy/privacyMode";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { useClientSettings, useEnvironmentSettings } from "../../hooks/useSettings";
import { useUiTranslation } from "../../hooks/useUiTranslation";
import { sourceControlEnvironment } from "../../state/sourceControl";
import { vcsEnvironment } from "../../state/vcs";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { MiddleTruncate } from "../ui/middle-truncate";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import {
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_LABEL_CLASS,
} from "./threadDetailsPanelStyles";
import { groupBranchIssues, type IssueBranch } from "./branchIssueGroups";
import { BranchIssueAssociationContext } from "./branchIssueAssociation";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentQuery } from "../../state/query";
import { RequirementsLink } from "../RequirementsLink";
import { ThreadIssueCreationButton } from "../requirements/ThreadIssueCreationButton";

function BranchRow({
  target,
  issue,
  current,
  refresh,
  inset = false,
}: {
  target: IssueBranch;
  issue?: BranchIssue;
  current: boolean;
  refresh: () => void;
  inset?: boolean;
}) {
  const t = useUiTranslation();
  const allowed = useAtomValue(
    sourceControlEnvironment.updateBranchIssues.permissionAtom(target.environmentId),
  );
  const update = useAtomCommand(sourceControlEnvironment.updateBranchIssues);
  const association = useContext(BranchIssueAssociationContext);
  const adding =
    association?.target?.environmentId === target.environmentId &&
    association.target.cwd === target.cwd &&
    association.target.branch === target.branch;
  function setAdding(open: boolean) {
    association?.setTarget(open ? target : null);
  }
  const [url, setUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function mutate() {
    const link = issue?.url ?? url.trim();
    if (!issue && parseBranchIssueUrl(link)?.provider !== target.provider) {
      setError(t("Enter valid issue links for this repository's hosting platform."));
      return;
    }
    setBusy(true);
    setError(null);
    const result = await update({
      environmentId: target.environmentId,
      input: {
        cwd: target.cwd,
        branch: target.branch,
        urls: [link],
        action: issue ? "disassociate" : "associate",
      },
    });
    setBusy(false);
    refresh();
    if (result._tag === "Success") {
      setAdding(false);
      setUrl("");
    } else {
      const failure = squashAtomCommandFailure(result);
      setError(
        t(
          failure instanceof Error
            ? failure.message
            : "Some links could not be updated. Refresh and retry.",
        ),
      );
    }
  }
  return (
    <div className={cn(inset ? "border-t border-border/50 px-2.5 py-1" : "py-0.5")}>
      <div className={cn("flex min-h-7 items-center gap-2", !inset && "pl-2.5 pr-1")}>
        <GitBranchIcon
          className={
            current ? "size-3.5 shrink-0 text-primary" : "size-3.5 shrink-0 text-muted-foreground"
          }
        />
        <Tooltip>
          <TooltipTrigger
            render={
              <div
                className={
                  current
                    ? "min-w-0 flex-1 text-xs font-medium text-primary"
                    : "min-w-0 flex-1 text-xs text-muted-foreground"
                }
              />
            }
          >
            <MiddleTruncate
              data-privacy={isSensitiveBranchName(target.branch) ? "title" : undefined}
              value={target.branch}
              showTitle={false}
            />
          </TooltipTrigger>
          <TooltipPopup>
            <div data-privacy={isSensitiveBranchName(target.branch) ? "title" : undefined}>
              {target.branch}
            </div>
            <div data-privacy="project">{target.cwd}</div>
          </TooltipPopup>
        </Tooltip>
        {!issue && !target.published ? (
          <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-2xs text-muted-foreground">
            {t("Not pushed")}
          </span>
        ) : null}
        {issue || target.published ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <ThreadDetailsControl
                  part="icon"
                  disabled={!allowed || busy}
                  aria-label={t(issue ? "Unlink issue" : "Link issues")}
                  onClick={() => (issue ? void mutate() : setAdding(!adding))}
                />
              }
            >
              {issue ? (
                <UnlinkIcon className="size-3.5 text-muted-foreground" />
              ) : (
                <PlusIcon className="size-3.5 text-muted-foreground" />
              )}
            </TooltipTrigger>
            <TooltipPopup>{t(issue ? "Unlink issue" : "Link issues")}</TooltipPopup>
          </Tooltip>
        ) : null}
      </div>
      {adding ? (
        <form
          className={cn("mt-1 space-y-2 rounded-lg bg-muted/40 p-2", !inset && "mx-1.5")}
          onSubmit={(event) => {
            event.preventDefault();
            void mutate();
          }}
        >
          <Input
            size="sm"
            aria-label={t("Issue links")}
            placeholder={t(branchIssuePlaceholder(target.provider))}
            value={url}
            onChange={(event) => setUrl(event.target.value)}
            disabled={busy}
          />
          <div className="flex justify-end gap-1.5">
            <Button
              variant="ghost"
              size="xs"
              disabled={busy}
              onClick={() => {
                setAdding(false);
                setError(null);
              }}
            >
              {t("Cancel")}
            </Button>
            <Button size="xs" type="submit" disabled={busy || !allowed || !url.trim()}>
              {t(busy ? "Linking..." : "Link issues")}
            </Button>
          </div>
        </form>
      ) : null}
      {error ? (
        <p role="alert" className={cn("py-1 text-xs text-destructive", !inset && "px-2.5")}>
          {error}
        </p>
      ) : null}
    </div>
  );
}

function IssueCard({
  issue,
  branches,
  currentCwd,
  refresh,
}: {
  issue: BranchIssue;
  branches: readonly IssueBranch[];
  currentCwd: string | null;
  refresh: () => void;
}) {
  const t = useUiTranslation();
  const [expanded, setExpanded] = useLocalStorage(
    `branch-issue-expanded:${branches[0]?.environmentId}:${issue.url}`,
    branches.some((branch) => branch.cwd === currentCwd),
    Schema.Boolean,
  );
  return (
    <article className="overflow-hidden rounded-lg border border-border/60 bg-background/35">
      <div className="px-2.5 py-2">
        <div className="mb-0.5 flex flex-wrap items-center gap-x-2 text-2xs text-muted-foreground">
          <span data-privacy="title" className="truncate">
            {issue.provider === "meituan" ? "MEP" : issue.repository} · #{issue.id}
          </span>
          {issue.state ? <span>{issue.state}</span> : null}
          <span className="ml-auto shrink-0 tabular-nums">
            {t("{count} branches", { count: branches.length })}
          </span>
        </div>
        <div className="flex items-start gap-1">
          <button
            type="button"
            className="min-w-0 flex-1 cursor-pointer text-left text-xs font-medium leading-snug text-foreground/90 wrap-anywhere hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
            aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}
          >
            <span data-privacy="title">{issue.title}</span>
          </button>
          <div className="flex shrink-0 items-center gap-0.5">
            <Tooltip>
              <TooltipTrigger
                render={
                  <ThreadDetailsControl
                    part="icon"
                    aria-label={t("View original")}
                    render={<a href={issue.url} target="_blank" rel="noopener noreferrer" />}
                  />
                }
              >
                <ExternalLinkIcon className="size-3.5 text-muted-foreground" />
              </TooltipTrigger>
              <TooltipPopup>{t("View original")}</TooltipPopup>
            </Tooltip>
            <ThreadDetailsControl
              part="icon"
              aria-label={t(expanded ? "Collapse issue" : "Expand issue")}
              aria-expanded={expanded}
              onClick={() => setExpanded(!expanded)}
            >
              <ChevronDownIcon
                className={cn(
                  "size-4 text-muted-foreground transition-transform duration-150 motion-reduce:transition-none",
                  expanded && "rotate-180",
                )}
              />
            </ThreadDetailsControl>
          </div>
        </div>
      </div>
      {expanded ? (
        <div>
          {branches.map((branch) => (
            <BranchRow
              key={JSON.stringify([branch.cwd, branch.branch])}
              target={branch}
              issue={issue}
              current={branch.cwd === currentCwd}
              refresh={refresh}
              inset
            />
          ))}
        </div>
      ) : null}
    </article>
  );
}

export function GroupedBranchIssuesPanel({
  environmentId,
  cwds,
  currentCwd,
  creationControl,
  projectId,
  threadId,
}: {
  environmentId: EnvironmentId;
  cwds: readonly string[];
  currentCwd: string | null;
  creationControl?: ReactNode;
  projectId?: ProjectId;
  threadId?: ThreadId;
}) {
  const t = useUiTranslation();
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const meituanRequirementsEnabled = useEnvironmentSettings(environmentId, (settings) =>
    isMeituanServiceEnabled(settings, "requirements"),
  );
  const meituanSourceControlEnabled = useEnvironmentSettings(environmentId, (settings) =>
    isMeituanServiceEnabled(settings, "sourceControl"),
  );
  const meituanEnabled = meituanRequirementsEnabled && meituanSourceControlEnabled;
  const linked = useEnvironmentQuery(
    threadId && config?.workItemDelivery === true
      ? serverEnvironment.workItemsLive({ environmentId, input: { threadId } })
      : null,
  );
  const projectSources = useEnvironmentQuery(
    !creationControl && projectId && threadId
      ? sourceControlEnvironment.issueSources({
          environmentId,
          input: { projectIds: [projectId] },
        })
      : null,
  );
  const hasIssueSources =
    (projectSources.data?.[0]?.sources.some(
      (source) => source.provider !== "meituan" || meituanRequirementsEnabled,
    ) ??
      false) ||
    projectSources.isPending;
  const threadIssues = (linked.data?.items ?? []).filter((item) => item.issue);
  const registry = useContext(RegistryContext);
  const showEmpty = useClientSettings((settings) => settings.branchIssuesShowEmpty);
  const canUpdateBranchIssues = useAtomValue(
    sourceControlEnvironment.updateBranchIssues.permissionAtom(environmentId),
  );
  const updateBranchIssues = useAtomCommand(sourceControlEnvironment.updateBranchIssues);
  const canMutateWorkItems = useAtomValue(
    serverEnvironment.mutateWorkItem.permissionAtom(environmentId),
  );
  const mutateWorkItem = useAtomCommand(serverEnvironment.mutateWorkItem);
  const [unlinkingId, setUnlinkingId] = useState<string | null>(null);
  async function unlinkThreadIssue(item: WorkItemSummary) {
    if (!threadId || unlinkingId) return;
    setUnlinkingId(item.id);
    await mutateWorkItem({
      environmentId,
      input: {
        type: "unlink_issue_thread",
        id: item.id,
        expectedVersion: item.version,
        commandId: CommandId.make(randomUUID()),
        threadId,
      },
    });
    setUnlinkingId(null);
  }
  const [expanded, setExpanded] = useLocalStorage(
    `branch-issues-expanded:${environmentId}`,
    true,
    Schema.Boolean,
  );
  const [unlinkedExpanded, setUnlinkedExpanded] = useLocalStorage(
    `branch-issues-unlinked-expanded:${environmentId}`,
    true,
    Schema.Boolean,
  );
  const query = Atom.make((get) =>
    [...new Set(cwds)].map((cwd) => {
      const statusAtom = vcsEnvironment.status({ environmentId, input: { cwd } });
      const status = get(statusAtom);
      const data = AsyncResult.getOrElse(status, () => null);
      const provider = data?.sourceControlProvider?.kind;
      const branch = data?.refName;
      const issueAtom =
        branch && (provider === "github" || (provider === "meituan" && meituanEnabled))
          ? sourceControlEnvironment.branchIssues({ environmentId, input: { cwd, branch } })
          : null;
      const issues = issueAtom ? get(issueAtom) : null;
      const result = issues ? AsyncResult.getOrElse(issues, () => null) : null;
      return {
        cwd,
        statusAtom,
        issueAtom,
        pending: (!data && status.waiting) || !!issues?.waiting,
        failed: status._tag === "Failure" || issues?._tag === "Failure",
        target: branch && provider && result ? { environmentId, cwd, branch, ...result } : null,
      };
    }),
  );
  const entries = useAtomValue(query);
  const { groups, unlinked } = groupBranchIssues(
    entries.flatMap((entry) => (entry.target ? [entry.target] : [])),
    currentCwd,
  );
  const pending = entries.some((entry) => entry.pending);
  const failed = entries.some((entry) => entry.failed);
  function refresh() {
    for (const entry of entries) {
      registry.refresh(entry.statusAtom);
      if (entry.issueAtom) registry.refresh(entry.issueAtom);
    }
  }
  async function handleIssueCreated(
    issue: Issue,
    target: IssueSource & { readonly projectId: ProjectId },
  ) {
    if (canUpdateBranchIssues) {
      const candidate =
        unlinked.find(
          (branch) =>
            branch.cwd === currentCwd && branch.published && branch.provider === target.provider,
        ) ?? unlinked.find((branch) => branch.published && branch.provider === target.provider);
      if (candidate) {
        await updateBranchIssues({
          environmentId,
          input: {
            cwd: candidate.cwd,
            branch: candidate.branch,
            urls: [issue.url],
            action: "associate",
          },
        });
      }
    }
    refresh();
  }
  const resolvedCreationControl =
    creationControl ??
    (projectId && threadId && hasIssueSources ? (
      <ThreadIssueCreationButton
        environmentId={environmentId}
        projectId={projectId}
        threadId={threadId}
        onIssueCreated={handleIssueCreated}
      />
    ) : null);
  const ungroupedThreadIssues = threadIssues.filter(
    (item) => !groups.some((group) => group.issue.url === item.issue?.url),
  );
  const totalCount = new Set([
    ...groups.map((group) => group.issue.url),
    ...threadIssues.map((item) => item.issue!.url),
  ]).size;
  if (
    !resolvedCreationControl &&
    !groups.length &&
    !ungroupedThreadIssues.length &&
    !pending &&
    !failed &&
    (!showEmpty || !unlinked.length)
  )
    return null;
  return (
    <section
      aria-label={t("Linked issues")}
      data-branch-issues-panel
      className="dropdown-glass shrink-0 overflow-hidden rounded-2xl p-2"
    >
      <div className="flex items-center gap-1">
        <ThreadDetailsControl
          part="row"
          className="flex-1"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          <Link2Icon className={THREAD_DETAILS_PANEL_ICON_CLASS} />
          <span className={cn(THREAD_DETAILS_PANEL_LABEL_CLASS, "min-w-0 truncate")}>
            {t("Linked issues")}
          </span>
          <span className="text-xs font-normal tabular-nums text-muted-foreground">
            {totalCount}
          </span>
        </ThreadDetailsControl>
        <div className="flex shrink-0 items-center gap-0.5 pr-1">
          <Tooltip>
            <TooltipTrigger
              render={
                <ThreadDetailsControl
                  part="icon"
                  aria-label={t("Refresh issues")}
                  disabled={pending}
                  onClick={refresh}
                />
              }
            >
              <RefreshCwIcon className="size-3.5 text-muted-foreground" />
            </TooltipTrigger>
            <TooltipPopup>{t("Refresh issues")}</TooltipPopup>
          </Tooltip>
          <ThreadDetailsControl
            part="icon"
            aria-label={t(expanded ? "Collapse linked issues" : "Expand linked issues")}
            aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}
          >
            <ChevronDownIcon
              className={cn(
                "size-4 text-muted-foreground transition-transform duration-150 motion-reduce:transition-none",
                expanded && "rotate-180",
              )}
            />
          </ThreadDetailsControl>
        </div>
      </div>
      <div hidden={!expanded} className="mt-1 space-y-1.5">
        {ungroupedThreadIssues.map((item) => (
          <article
            key={item.id}
            className="rounded-lg border border-border/60 bg-background/35 px-2.5 py-2"
          >
            <div className="mb-0.5 flex items-center gap-x-1.5 text-2xs text-muted-foreground">
              <span data-privacy="title" className="truncate">
                {item.issue!.provider === "meituan" ? "MEP" : item.issue!.repository} · #
                {item.issue!.id}
              </span>
            </div>
            <div className="flex items-start gap-1">
              <RequirementsLink
                className="min-w-0 flex-1 text-left text-xs font-medium leading-snug text-foreground/90 wrap-anywhere hover:text-primary"
                search={{
                  environmentId,
                  provider: item.issue!.provider,
                  issueId: item.issue!.id,
                  issueProjectId: item.projectId,
                  issueScope: item.issue!.repository,
                }}
              >
                <span data-privacy="title">{item.title}</span>
              </RequirementsLink>
              <Tooltip>
                <TooltipTrigger
                  render={
                    <ThreadDetailsControl
                      part="icon"
                      aria-label={t("View original")}
                      render={
                        <a href={item.issue!.url} target="_blank" rel="noopener noreferrer" />
                      }
                    />
                  }
                >
                  <ExternalLinkIcon className="size-3.5 text-muted-foreground" />
                </TooltipTrigger>
                <TooltipPopup>{t("View original")}</TooltipPopup>
              </Tooltip>
              <Tooltip>
                <TooltipTrigger
                  render={
                    <ThreadDetailsControl
                      part="icon"
                      disabled={!canMutateWorkItems || unlinkingId === item.id}
                      aria-label={t("Unlink from this thread")}
                      onClick={() => void unlinkThreadIssue(item)}
                    />
                  }
                >
                  <UnlinkIcon className="size-3.5 text-muted-foreground" />
                </TooltipTrigger>
                <TooltipPopup>{t("Unlink from this thread")}</TooltipPopup>
              </Tooltip>
            </div>
          </article>
        ))}
        {groups.map((group) => (
          <IssueCard key={group.issue.url} {...group} currentCwd={currentCwd} refresh={refresh} />
        ))}
        {resolvedCreationControl}
        {pending ? <p className="px-2.5 text-xs text-muted-foreground">{t("Loading...")}</p> : null}
        {failed ? (
          <div role="alert" className="flex items-center gap-1 px-2.5 text-xs text-destructive">
            <span>{t("Could not load linked issues.")}</span>
            <Button variant="ghost" size="xs" onClick={refresh}>
              {t("Retry")}
            </Button>
          </div>
        ) : null}
        {unlinked.length && showEmpty ? (
          <section aria-label={t("Unlinked branches")} className="border-t border-border/50 pt-1.5">
            <div className="flex min-h-7 items-center gap-1">
              <button
                type="button"
                className="flex min-h-7 min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-lg px-2.5 text-left text-2xs font-medium text-muted-foreground hover:text-foreground/80 focus-visible:outline-2 focus-visible:outline-ring"
                aria-expanded={unlinkedExpanded}
                onClick={() => setUnlinkedExpanded(!unlinkedExpanded)}
              >
                <span className="truncate">{t("Unlinked branches")}</span>
                <span className="tabular-nums">{unlinked.length}</span>
              </button>
              <div className="flex shrink-0 items-center pr-1">
                <ThreadDetailsControl
                  part="icon"
                  aria-label={t(
                    unlinkedExpanded ? "Collapse unlinked branches" : "Expand unlinked branches",
                  )}
                  aria-expanded={unlinkedExpanded}
                  onClick={() => setUnlinkedExpanded(!unlinkedExpanded)}
                >
                  <ChevronDownIcon
                    className={cn(
                      "size-4 text-muted-foreground transition-transform duration-150 motion-reduce:transition-none",
                      unlinkedExpanded && "rotate-180",
                    )}
                  />
                </ThreadDetailsControl>
              </div>
            </div>
            <div hidden={!unlinkedExpanded} className="mt-0.5 space-y-0.5">
              {unlinked.map((target) => (
                <BranchRow
                  key={JSON.stringify([target.cwd, target.branch])}
                  target={target}
                  current={target.cwd === currentCwd}
                  refresh={refresh}
                />
              ))}
            </div>
          </section>
        ) : null}
      </div>
    </section>
  );
}
