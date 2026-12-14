import { useAtomValue } from "@effect/atom-react";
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
import { RequirementsLink } from "../RequirementsLink";
import { randomUUID } from "~/lib/utils";
import {
  ChevronDownIcon,
  ChevronRightIcon,
  ExternalLinkIcon,
  Link2Icon,
  PlusIcon,
  RefreshCwIcon,
  UnlinkIcon,
} from "lucide-react";
import { useState, type ReactNode } from "react";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { useClientSettings, useEnvironmentSettings } from "../../hooks/useSettings";
import { useUiTranslation } from "../../hooks/useUiTranslation";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { sourceControlEnvironment } from "../../state/sourceControl";
import { useAtomCommand } from "../../state/use-atom-command";
import { vcsEnvironment } from "../../state/vcs";
import ChatMarkdown from "../ChatMarkdown";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Tooltip, TooltipTrigger, TooltipPopup } from "../ui/tooltip";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { THREAD_DETAILS_PANEL_ICON_CLASS } from "./threadDetailsPanelStyles";
import { ThreadIssueCreationButton } from "../requirements/ThreadIssueCreationButton";

type Target = { environmentId: EnvironmentId; cwd: string; branch: string };

function IssueBody({ target, issue }: { target: Target; issue: BranchIssue }) {
  const t = useUiTranslation();
  const detail = useEnvironmentQuery(
    sourceControlEnvironment.branchIssueDetail({
      environmentId: target.environmentId,
      input: { cwd: target.cwd, branch: target.branch, url: issue.url },
    }),
  );
  if (detail.error)
    return (
      <div role="alert" className="text-xs text-destructive">
        {t("Could not load issue details.")}{" "}
        <Button variant="ghost" size="xs" onClick={detail.refresh}>
          {t("Retry")}
        </Button>
      </div>
    );
  if (!detail.data) return <p className="text-xs text-muted-foreground">{t("Loading...")}</p>;
  return (
    <div className="max-h-80 overflow-auto text-xs wrap-anywhere">
      {detail.data.body ? (
        <div data-privacy="message">
          <ChatMarkdown
            className="text-xs leading-5 [&_p]:my-2 [&_ul]:my-2 [&_ol]:my-2"
            text={detail.data.body}
            cwd={undefined}
            environmentId={target.environmentId}
          />
        </div>
      ) : (
        <p className="text-muted-foreground">{t("No description.")}</p>
      )}
    </div>
  );
}

function IssueRow({
  target,
  issue,
  allowed,
  busy,
  remove,
}: {
  target: Target;
  issue: BranchIssue;
  allowed: boolean;
  busy: boolean;
  remove: () => void;
}) {
  const t = useUiTranslation();
  const defaultExpanded = useClientSettings((settings) => settings.branchIssuesExpanded);
  const [expanded, setExpanded] = useState(defaultExpanded);
  return (
    <div className="border-t border-border/50">
      <div className="flex items-start gap-1 pr-3">
        <button
          type="button"
          className="flex min-w-0 flex-1 items-start gap-2 px-4 py-3 text-left hover:bg-accent/40"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? (
            <ChevronDownIcon className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
          ) : (
            <ChevronRightIcon className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
          )}
          <span className="min-w-0 flex-1">
            <span
              data-privacy="title"
              className="mb-1 block text-xs font-medium leading-5 wrap-anywhere"
            >
              {issue.title}
            </span>
            <span className="mb-1 flex flex-wrap gap-x-2 text-2xs text-muted-foreground">
              <span data-privacy="title">
                {issue.provider === "meituan" ? t("MEP ONES") : issue.repository} #{issue.id}
              </span>
              <span>{issue.state}</span>
            </span>
          </span>
        </button>
        <div className="shrink-0 pt-3">
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  variant="ghost"
                  size="icon-xs"
                  aria-label={t("View original")}
                  render={<a href={issue.url} target="_blank" rel="noopener noreferrer" />}
                />
              }
            >
              <ExternalLinkIcon />
            </TooltipTrigger>
            <TooltipPopup>{t("View original")}</TooltipPopup>
          </Tooltip>
        </div>
      </div>
      {expanded ? (
        <div className="space-y-2 px-4 pb-3 pl-9">
          <IssueBody target={target} issue={issue} />
          <div className="flex items-center justify-end gap-2">
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    aria-label={t("Unlink issue")}
                    disabled={!allowed || busy}
                    onClick={remove}
                  />
                }
              >
                <UnlinkIcon />
              </TooltipTrigger>
              <TooltipPopup>{t("Unlink issue")}</TooltipPopup>
            </Tooltip>
          </div>
        </div>
      ) : null}
    </div>
  );
}

function ThreadIssueRow({
  environmentId,
  threadId,
  item,
}: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  item: WorkItemSummary;
}) {
  const t = useUiTranslation();
  const allowed = useAtomValue(serverEnvironment.mutateWorkItem.permissionAtom(environmentId));
  const mutate = useAtomCommand(serverEnvironment.mutateWorkItem);
  const [unlinking, setUnlinking] = useState(false);
  const issue = item.issue;
  async function unlink() {
    if (unlinking) return;
    setUnlinking(true);
    await mutate({
      environmentId,
      input: {
        type: "unlink_issue_thread",
        id: item.id,
        expectedVersion: item.version,
        commandId: CommandId.make(randomUUID()),
        threadId,
      },
    });
    setUnlinking(false);
  }
  return (
    <div className="flex items-start gap-1 border-t border-border/50 px-4 py-2">
      <RequirementsLink
        className="min-w-0 flex-1 text-left text-xs font-medium leading-snug text-foreground/90 wrap-anywhere hover:text-primary"
        search={
          issue
            ? {
                environmentId,
                provider: issue.provider,
                issueId: issue.id,
                issueProjectId: item.projectId,
                issueScope: issue.repository,
              }
            : { environmentId, workItemId: item.id }
        }
      >
        <span data-privacy="title">{item.title}</span>
      </RequirementsLink>
      {issue ? (
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label={t("View original")}
                render={<a href={issue.url} target="_blank" rel="noopener noreferrer" />}
              />
            }
          >
            <ExternalLinkIcon />
          </TooltipTrigger>
          <TooltipPopup>{t("View original")}</TooltipPopup>
        </Tooltip>
      ) : null}
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label={t("Unlink from this thread")}
              disabled={!allowed || unlinking}
              onClick={() => void unlink()}
            />
          }
        >
          <UnlinkIcon />
        </TooltipTrigger>
        <TooltipPopup>{t("Unlink from this thread")}</TooltipPopup>
      </Tooltip>
    </div>
  );
}

function IssueList({
  target,
  provider,
  separate,
  creationControl,
  projectId,
  threadId,
  threadIssues,
}: {
  target: Target;
  provider: string;
  separate: boolean;
  creationControl?: ReactNode;
  projectId?: ProjectId | undefined;
  threadId?: ThreadId | undefined;
  threadIssues: ReadonlyArray<WorkItemSummary>;
}) {
  const t = useUiTranslation();
  const showEmpty = useClientSettings((settings) => settings.branchIssuesShowEmpty);
  const allowed = useAtomValue(
    sourceControlEnvironment.updateBranchIssues.permissionAtom(target.environmentId),
  );
  const update = useAtomCommand(sourceControlEnvironment.updateBranchIssues);
  const query = useEnvironmentQuery(
    sourceControlEnvironment.branchIssues({
      environmentId: target.environmentId,
      input: { cwd: target.cwd, branch: target.branch },
    }),
  );
  const [adding, setAdding] = useState(false);
  const [links, setLinks] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [limit, setLimit] = useState(4);
  const issues = query.data?.issues ?? [];
  const unpublished = query.data?.published === false;
  const issueUrls = new Set(issues.map((issue) => issue.url));
  const ungroupedThreadIssues = threadIssues.filter(
    (item) => item.issue && !issueUrls.has(item.issue.url),
  );
  async function mutate(urls: string[], action: "associate" | "disassociate") {
    if (!urls.length || urls.some((url) => parseBranchIssueUrl(url)?.provider !== provider)) {
      setError(t("Enter valid issue links for this repository's hosting platform."));
      return;
    }
    setBusy(true);
    setError(null);
    const result = await update({
      environmentId: target.environmentId,
      input: { cwd: target.cwd, branch: target.branch, urls, action },
    });
    setBusy(false);
    query.refresh();
    if (result._tag === "Success") {
      setLinks("");
      setAdding(false);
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
  async function handleIssueCreated(
    issue: Issue,
    createdTarget: IssueSource & { readonly projectId: ProjectId },
  ) {
    if (allowed && !unpublished && issues.length === 0 && createdTarget.provider === provider) {
      await update({
        environmentId: target.environmentId,
        input: {
          cwd: target.cwd,
          branch: target.branch,
          urls: [issue.url],
          action: "associate",
        },
      });
    }
    query.refresh();
  }
  const resolvedCreationControl =
    creationControl ??
    (projectId && threadId ? (
      <ThreadIssueCreationButton
        environmentId={target.environmentId}
        projectId={projectId}
        threadId={threadId}
        onIssueCreated={handleIssueCreated}
      />
    ) : null);
  if (
    query.data &&
    issues.length === 0 &&
    ungroupedThreadIssues.length === 0 &&
    !showEmpty &&
    !adding
  )
    return resolvedCreationControl ? (
      <div className="px-2 pb-1.5 empty:hidden">{resolvedCreationControl}</div>
    ) : null;
  return (
    <section
      aria-label={t("Linked issues")}
      data-branch-issues-panel
      className={
        separate
          ? "dropdown-glass shrink-0 overflow-hidden rounded-2xl p-2"
          : "border-t border-border/50 pt-1.5"
      }
    >
      <div className="flex min-h-8 items-center gap-2 pr-1 pl-2.5">
        <Link2Icon className={THREAD_DETAILS_PANEL_ICON_CLASS} />
        <h3 className="min-w-0 flex-1 text-xs font-medium text-foreground/80">
          {t("Linked issues")}{" "}
          <span className="text-xs font-normal tabular-nums text-muted-foreground">
            {issues.length + ungroupedThreadIssues.length}
          </span>
        </h3>
        <div className="flex shrink-0 items-center gap-0.5">
          <Tooltip>
            <TooltipTrigger
              render={
                <ThreadDetailsControl
                  part="icon"
                  aria-label={t("Refresh issues")}
                  disabled={query.isPending || busy}
                  onClick={query.refresh}
                />
              }
            >
              <RefreshCwIcon className="size-3.5 text-muted-foreground" />
            </TooltipTrigger>
            <TooltipPopup>{t("Refresh issues")}</TooltipPopup>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger
              render={
                <ThreadDetailsControl
                  part="icon"
                  aria-label={t("Link issues")}
                  disabled={!allowed || busy || !query.data || unpublished || issues.length > 0}
                  onClick={() => setAdding(!adding)}
                />
              }
            >
              <PlusIcon className="size-3.5 text-muted-foreground" />
            </TooltipTrigger>
            <TooltipPopup>
              {t(
                unpublished
                  ? "Push this branch before linking an issue."
                  : issues.length > 0
                    ? "Each branch can link one issue. Unlink the existing issue first."
                    : "Link issues",
              )}
            </TooltipPopup>
          </Tooltip>
        </div>
      </div>
      {resolvedCreationControl ? (
        <div className="mt-0.5 empty:hidden">{resolvedCreationControl}</div>
      ) : null}
      {threadId
        ? ungroupedThreadIssues.map((item) => (
            <ThreadIssueRow
              key={item.id}
              environmentId={target.environmentId}
              threadId={threadId}
              item={item}
            />
          ))
        : null}
      {query.data && !unpublished && issues.length === 0 && ungroupedThreadIssues.length === 0 ? (
        <p className="px-2.5 pb-1.5 text-xs text-muted-foreground">
          {t("No issues linked to this branch.")}
        </p>
      ) : null}
      {unpublished ? (
        <p className="px-2.5 pb-2 text-xs text-muted-foreground">
          {t("Push this branch before linking an issue.")}
        </p>
      ) : null}
      {query.error ? (
        <div role="alert" className="px-2.5 pb-2 text-xs text-destructive">
          {t("Could not load linked issues.")}{" "}
          <Button variant="ghost" size="xs" onClick={query.refresh}>
            {t("Retry")}
          </Button>
        </div>
      ) : null}
      {!query.data && !query.error ? (
        <p className="px-2.5 pb-2 text-xs text-muted-foreground">{t("Loading...")}</p>
      ) : null}
      {issues.slice(0, limit).map((issue) => (
        <IssueRow
          key={issue.url}
          target={target}
          issue={issue}
          allowed={allowed}
          busy={busy}
          remove={() => void mutate([issue.url], "disassociate")}
        />
      ))}
      {issues.length > limit ? (
        <div className="px-4 py-2">
          <Button variant="ghost" size="xs" onClick={() => setLimit(limit + 10)}>
            {t("Show more")}
          </Button>
        </div>
      ) : null}
      {adding && !unpublished && issues.length === 0 ? (
        <form
          className="space-y-2 border-t border-border/50 p-3"
          onSubmit={(event) => {
            event.preventDefault();
            void mutate(
              links
                .split(/\r?\n/)
                .map((line) => line.trim())
                .filter(Boolean),
              "associate",
            );
          }}
        >
          <Input
            size="sm"
            aria-label={t("Issue links")}
            placeholder={t(branchIssuePlaceholder(provider))}
            value={links}
            onChange={(event) => setLinks(event.target.value)}
            disabled={busy}
          />
          <div className="flex justify-end gap-2">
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
            <Button size="xs" disabled={busy || !allowed || !links.trim()} type="submit">
              <Link2Icon />
              {t(busy ? "Linking..." : "Link issues")}
            </Button>
          </div>
        </form>
      ) : null}
      {error ? (
        <p role="alert" className="px-4 pb-3 text-xs text-destructive">
          {error}
        </p>
      ) : null}
    </section>
  );
}

export function BranchIssuesPanel({
  environmentId,
  cwd,
  separate = false,
  creationControl,
  projectId,
  threadId,
}: {
  environmentId: EnvironmentId;
  cwd: string;
  separate?: boolean;
  creationControl?: ReactNode;
  projectId?: ProjectId | undefined;
  threadId?: ThreadId | undefined;
}) {
  const status = useEnvironmentQuery(vcsEnvironment.status({ environmentId, input: { cwd } }));
  const meituanEnabled = useEnvironmentSettings(
    environmentId,
    (settings) =>
      isMeituanServiceEnabled(settings, "requirements") &&
      isMeituanServiceEnabled(settings, "sourceControl"),
  );
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const linked = useEnvironmentQuery(
    threadId && config?.workItemDelivery === true
      ? serverEnvironment.workItemsLive({ environmentId, input: { threadId } })
      : null,
  );
  const threadIssueItems = (linked.data?.items ?? []).filter((item) => item.issue);
  const provider = status.data?.sourceControlProvider?.kind;
  const branch = status.data?.refName;
  if (
    !branch ||
    (provider !== "github" && provider !== "meituan") ||
    (provider === "meituan" && !meituanEnabled)
  ) {
    const fallbackCreation =
      creationControl ??
      (projectId && threadId ? (
        <ThreadIssueCreationButton
          environmentId={environmentId}
          projectId={projectId}
          threadId={threadId}
        />
      ) : null);
    if (!fallbackCreation && threadIssueItems.length === 0) return null;
    return (
      <div className="space-y-1">
        {fallbackCreation ? (
          <div className="px-2 pb-1.5 empty:hidden">{fallbackCreation}</div>
        ) : null}
        {threadId
          ? threadIssueItems.map((item) => (
              <ThreadIssueRow
                key={item.id}
                environmentId={environmentId}
                threadId={threadId}
                item={item}
              />
            ))
          : null}
      </div>
    );
  }
  return (
    <IssueList
      key={`${environmentId}:${cwd}:${branch}`}
      target={{ environmentId, cwd, branch }}
      provider={provider}
      separate={separate}
      creationControl={creationControl}
      projectId={projectId}
      threadId={threadId}
      threadIssues={threadIssueItems}
    />
  );
}
