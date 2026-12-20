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
  EllipsisIcon,
  Link2Icon,
  TicketIcon,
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
import ChatMarkdown from "../ChatMarkdown";
import {
  Dialog,
  DialogTrigger,
  DialogPopup,
  DialogHeader,
  DialogTitle,
  DialogPanel,
} from "../ui/dialog";
import { Menu, MenuTrigger, MenuPopup, MenuItem } from "../ui/menu";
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
      <div role="alert" className="text-xs text-destructive-foreground">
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

function BranchRow({
  target,
  issue,
  name,
  refresh,
}: {
  target: IssueBranch;
  issue?: BranchIssue;
  name?: string | undefined;
  refresh: () => void;
}) {
  const t = useUiTranslation();
  const allowed = useAtomValue(
    sourceControlEnvironment.updateBranchIssues.permissionAtom(target.environmentId),
  );
  const update = useAtomCommand(sourceControlEnvironment.updateBranchIssues);
  const association = useContext(BranchIssueAssociationContext);
  const adding =
    !issue &&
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
    <div className="py-0.5">
      <div className="flex min-h-7 items-center gap-2 text-xs text-muted-foreground">
        <Tooltip>
          <TooltipTrigger
            render={
              <span
                className="min-w-0 flex-1 truncate"
                data-privacy={name ? "project" : undefined}
              />
            }
          >
            {issue
              ? name
              : name
                ? t("{name} not linked", { name })
                : t("Current branch not linked")}
          </TooltipTrigger>
          <TooltipPopup>
            <div data-privacy={isSensitiveBranchName(target.branch) ? "title" : undefined}>
              {target.branch}
            </div>
            <div data-privacy="project">{target.cwd}</div>
          </TooltipPopup>
        </Tooltip>
        {issue ? (
          <Button
            size="xs"
            variant="ghost"
            disabled={!allowed || busy}
            onClick={() => void mutate()}
          >
            <UnlinkIcon />
            {t("Unlink issue")}
          </Button>
        ) : target.published ? (
          <ThreadDetailsControl
            part="meta"
            disabled={!allowed || busy}
            aria-expanded={adding}
            onClick={() => setAdding(!adding)}
          >
            {t("Link")}
          </ThreadDetailsControl>
        ) : (
          <Tooltip>
            <TooltipTrigger render={<span className="rounded bg-muted px-1.5 py-0.5 text-2xs" />}>
              {t("Not pushed")}
            </TooltipTrigger>
            <TooltipPopup>{t("Push this branch before linking an issue.")}</TooltipPopup>
          </Tooltip>
        )}
      </div>
      {adding ? (
        <form
          className={"mt-1 space-y-2 rounded-lg bg-muted/40 p-2"}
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
        <p role="alert" className={"py-1 text-xs text-destructive-foreground"}>
          {error}
        </p>
      ) : null}
    </div>
  );
}

export function GroupedBranchIssuesPanel({
  environmentId,
  cwds,
  repositoryNames,
  separate = false,
  currentCwd,
  creationControl,
  projectId,
  threadId,
}: {
  environmentId: EnvironmentId;
  cwds: readonly string[];
  repositoryNames?: ReadonlyMap<string, string>;
  separate?: boolean;
  currentCwd: string | null;
  creationControl?: ReactNode;
  projectId?: ProjectId | undefined;
  threadId?: ThreadId | undefined;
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
  const expandDescriptions = useClientSettings((settings) => settings.branchIssuesExpanded);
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
    !repositoryNames && cwds.length === 1
      ? `branch-issues-expanded:${environmentId}:${cwds[0]}`
      : `branch-issues-expanded:${environmentId}`,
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
    linked.refresh();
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
  function repositoryName(branch: IssueBranch) {
    return (
      repositoryNames?.get(branch.cwd) ??
      branch.cwd.split(/[\\/]/).filter(Boolean).at(-1) ??
      branch.cwd
    );
  }
  const tickets = new Map<
    string,
    {
      issue: NonNullable<WorkItemSummary["issue"]>;
      title: string;
      group?: (typeof groups)[number];
      item?: WorkItemSummary;
    }
  >();
  for (const group of groups) {
    tickets.set(group.issue.url, { issue: group.issue, title: group.issue.title, group });
  }
  for (const item of threadIssues) {
    if (!item.issue) continue;
    const existing = tickets.get(item.issue.url);
    tickets.set(item.issue.url, {
      ...(existing ?? { issue: item.issue, title: item.title }),
      item,
    });
  }
  if (
    !resolvedCreationControl &&
    !tickets.size &&
    !pending &&
    (!failed || !hasIssueSources) &&
    (!showEmpty || !unlinked.length)
  )
    return null;
  return (
    <section
      aria-label={t("Linked issues")}
      data-branch-issues-panel
      className={cn("min-w-0", separate && "dropdown-glass shrink-0 rounded-2xl p-2")}
    >
      <div className="flex items-center gap-1 pe-1">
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
          {tickets.size > 0 ? (
            <span className="rounded bg-muted px-1.5 text-2xs tabular-nums text-muted-foreground">
              {tickets.size}
            </span>
          ) : null}
          <ChevronDownIcon
            className={cn("size-3.5 text-muted-foreground", expanded && "rotate-180")}
          />
        </ThreadDetailsControl>
        {resolvedCreationControl}
        <Menu>
          <MenuTrigger
            render={<Button variant="ghost" size="icon-xs" aria-label={t("Issue actions")} />}
          >
            <EllipsisIcon aria-hidden />
          </MenuTrigger>
          <MenuPopup align="end">
            <MenuItem disabled={pending} onClick={refresh}>
              <RefreshCwIcon />
              {t("Refresh issues")}
            </MenuItem>
          </MenuPopup>
        </Menu>
      </div>
      <div hidden={!expanded} className="space-y-0.5 px-2.5">
        {[...tickets.values()].map(({ issue, title, group, item }) => {
          const firstBranch = group?.branches[0];
          return (
            <Dialog key={issue.url}>
              <DialogTrigger
                render={
                  <button
                    type="button"
                    className="flex w-full min-w-0 cursor-pointer items-start gap-1.5 rounded-lg py-1 text-left text-xs hover:bg-accent/40"
                  />
                }
              >
                <TicketIcon className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-medium" data-privacy="title">
                    {title}
                  </span>
                  <span
                    data-privacy="project"
                    className="block truncate text-2xs text-muted-foreground"
                  >
                    {group ? group.branches.map(repositoryName).join(" · ") : t("Current thread")}
                  </span>
                </span>
                <span data-privacy="title" className="text-2xs text-muted-foreground">
                  #{issue.id}
                </span>
              </DialogTrigger>
              <DialogPopup>
                <DialogHeader>
                  <DialogTitle data-privacy="title">{title}</DialogTitle>
                  <a
                    href={issue.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="flex items-center gap-1 text-xs text-muted-foreground hover:text-primary"
                  >
                    <span data-privacy="title">
                      {issue.provider === "meituan" ? "MEP" : issue.repository} #{issue.id}
                    </span>
                    {group?.issue.state} · {t("View original")}{" "}
                    <ExternalLinkIcon className="size-3" />
                  </a>
                </DialogHeader>
                <DialogPanel>
                  {group && firstBranch ? (
                    <details open={expandDescriptions}>
                      <summary className="cursor-pointer text-xs text-muted-foreground">
                        {t("Description")}
                      </summary>
                      <IssueBody target={firstBranch} issue={group.issue} />
                    </details>
                  ) : null}
                  {group?.branches.map((branch) => (
                    <BranchRow
                      key={branch.cwd}
                      name={repositoryName(branch)}
                      target={branch}
                      issue={group.issue}
                      refresh={refresh}
                    />
                  ))}
                  {item ? (
                    <div className="flex items-center justify-between gap-2 text-xs">
                      <RequirementsLink
                        className="truncate hover:text-primary"
                        search={{
                          environmentId,
                          provider: issue.provider,
                          issueId: issue.id,
                          issueProjectId: item.projectId,
                          issueScope: issue.repository,
                        }}
                      >
                        <span data-privacy="title">{item.title}</span>
                      </RequirementsLink>
                      <Button
                        size="xs"
                        variant="ghost"
                        disabled={!canMutateWorkItems || !!unlinkingId}
                        onClick={() => void unlinkThreadIssue(item)}
                      >
                        {t("Unlink from this thread")}
                      </Button>
                    </div>
                  ) : null}
                </DialogPanel>
              </DialogPopup>
            </Dialog>
          );
        })}
        {pending ? <p className="text-xs text-muted-foreground">{t("Loading...")}</p> : null}
        {failed ? (
          hasIssueSources ? (
            <div
              role="alert"
              className="flex items-center gap-1 text-xs text-destructive-foreground"
            >
              {t("Could not load linked issues.")}
              <Button variant="ghost" size="xs" onClick={refresh}>
                {t("Retry")}
              </Button>
            </div>
          ) : (
            <div className="flex items-center gap-1 text-xs text-muted-foreground">
              {t("Could not load linked issues.")}
              <Button variant="ghost" size="xs" onClick={refresh}>
                {t("Retry")}
              </Button>
            </div>
          )
        ) : null}
        {showEmpty
          ? unlinked.map((target) => (
              <BranchRow
                key={JSON.stringify([target.cwd, target.branch])}
                target={target}
                name={repositoryNames || cwds.length > 1 ? repositoryName(target) : undefined}
                refresh={refresh}
              />
            ))
          : null}
      </div>
    </section>
  );
}
