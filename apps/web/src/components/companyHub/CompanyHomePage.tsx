import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  AuthFilesystemReadScope,
  type CompanyDraft,
  type ProjectId,
  type ProviderDriverKind,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { Link, useNavigate } from "@tanstack/react-router";
import { AsyncResult } from "effect/reactivity";
import { T, useGT, useMessages, plural, part } from "gt-react";
import {
  BuildingIcon,
  ChevronDownIcon,
  Code2Icon,
  FolderIcon,
  FolderPlusIcon,
  Link2Icon,
  PlusIcon,
  SettingsIcon,
  UnlinkIcon,
} from "lucide-react";
import { useEffect, useState } from "react";

import {
  isCompanyGroup,
  resolveCompanyHierarchy,
  setActiveCompanyKey,
  type CompanyWorkspaceEntry,
} from "~/companyWorkspace";
import { isElectron } from "~/env";
import { useCompanyActions } from "~/hooks/useCompanyActions";
import { useNewThreadHandler } from "~/hooks/useHandleNewThread";
import { useProviderEntryByEnvironmentAndInstanceId } from "~/hooks/useProviderEntryByEnvironmentAndInstanceId";
import { cn } from "~/lib/utils";
import type { SidebarProjectSnapshot } from "~/sidebarProjectGrouping";
import { companyChannelEnvironment } from "~/state/companyChannels";
import { useThreadShells } from "~/state/entities";
import { environmentPresentations } from "~/state/presentation";
import { useEnvironmentScope } from "~/state/session";
import { buildThreadRouteParams } from "~/threadRoutes";
import { formatRelativeTimeLabel } from "~/timestampFormat";
import ChatMarkdown from "../ChatMarkdown";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { ProjectFavicon } from "../ProjectFavicon";
import { useSettingsProjectGroups } from "../settings/useSettingsProjectGroups";
import { ThreadRowLeadingStatus } from "../ThreadStatusIndicators";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "../ui/empty";
import { SidebarInset } from "../ui/sidebar";
import {
  WorkspaceBreadcrumb,
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbSeparator,
} from "../WorkspaceBreadcrumb";
import { WorkspacePageContainer } from "../WorkspacePageContainer";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { CompanyActivitySection } from "./CompanyActivitySection";
import { CompanyBrainRecordsSection } from "./CompanyBrainRecordsSection";
import { channelFailure } from "./companyChannels.logic";
import {
  buildWorkTaskPrompt,
  COMPANY_DIR,
  connectedBridgeAgents,
  type BridgeAgent,
  WORK_TASK_PRESETS,
} from "./companyHub.logic";
import { CompanyInboxSection } from "./CompanyInboxSection";
import { CompanyOutboxSection } from "./CompanyOutboxSection";
import { CompanyRoutinesSection } from "./CompanyRoutinesSection";
import { CompanyBrainSetup, companyProjectOf, useCompanyBrainFile } from "./CompanySetup";
import { CompanyTeamSection } from "./CompanyTeamSection";
import { AddCompanyProjectDialog, CreateCompanyDialog } from "./CompanyWorkspaceDialogs";
import { useStartWorkThread } from "./useStartWorkThread";

type CompanyTab = "overview" | "operations" | "brain";

const PRIMARY_PRESET_IDS = new Set(["code", "outbound", "email", "social", "customer-success"]);
const RECENT_THREAD_LIMIT = 10;

export function CompanyHomePage(props: { readonly projectKey: string }) {
  const gt = useGT();
  const navigate = useNavigate();
  const groups = useSettingsProjectGroups();
  const hierarchy = resolveCompanyHierarchy(groups);

  const directEntry = hierarchy.byCompanyKey.get(props.projectKey);
  const ownedEntry = hierarchy.ownerByProjectKey.get(props.projectKey);
  const fallbackGroup = groups.find((group) => group.projectKey === props.projectKey);
  const entry: CompanyWorkspaceEntry | null =
    directEntry ??
    ownedEntry ??
    (fallbackGroup
      ? {
          company: fallbackGroup,
          codebase: null,
          projects: [],
          allGroups: [fallbackGroup],
          allProjectKeys: new Set([fallbackGroup.projectKey]),
          allMemberKeys: new Set(
            fallbackGroup.memberProjects.map((m) => `${m.environmentId}:${m.id}`),
          ),
        }
      : null);

  const companyKeyToSync =
    entry !== null && isCompanyGroup(entry.company) ? entry.company.projectKey : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the active company workspace synchronized when opening a company directly by URL
  useEffect(() => {
    if (companyKeyToSync !== null) {
      setActiveCompanyKey(companyKeyToSync);
    }
  }, [companyKeyToSync]);

  const [tab, setTab] = useState<CompanyTab>("overview");
  const [addProjectOpen, setAddProjectOpen] = useState(false);
  const [addProjectMode, setAddProjectMode] = useState<"create" | "attach" | "codebase">("create");
  const { promoteProjectToCompany } = useCompanyActions();

  if (!entry) {
    return (
      <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
        <WorkspacePageHeader electron={isElectron} className="bg-background">
          <WorkspaceBreadcrumb ariaLabel={gt`Company`} className="overflow-hidden">
            <WorkspaceBreadcrumbItem>
              <Link to="/company" className="hover:text-foreground">
                <T>Companies</T>
              </Link>
            </WorkspaceBreadcrumbItem>
          </WorkspaceBreadcrumb>
        </WorkspacePageHeader>
        <div className="min-h-0 flex-1 overflow-y-auto">
          <WorkspacePageContainer>
            <Empty>
              <EmptyHeader>
                <EmptyTitle>
                  <T>Company not found</T>
                </EmptyTitle>
                <EmptyDescription>
                  <T>This company may have been archived or removed.</T>
                </EmptyDescription>
              </EmptyHeader>
              <Button size="sm" variant="outline" render={<Link to="/company" />}>
                <T>View all companies</T>
              </Button>
            </Empty>
          </WorkspacePageContainer>
        </div>
      </SidebarInset>
    );
  }

  const company = entry.company;
  const primary = companyProjectOf(company);
  const isMarkedCompany = isCompanyGroup(company);
  const attachableProjects =
    addProjectMode === "codebase"
      ? [...entry.projects, ...hierarchy.standaloneProjects].filter(
          (candidate) => candidate.projectKey !== company.projectKey,
        )
      : hierarchy.standaloneProjects.filter(
          (candidate) => candidate.projectKey !== company.projectKey,
        );

  const openAddDialog = (mode: "create" | "attach" | "codebase") => {
    setAddProjectMode(mode);
    setAddProjectOpen(true);
  };

  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <WorkspacePageHeader electron={isElectron} className="bg-background">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <WorkspaceBreadcrumb ariaLabel={company.displayName} className="min-w-0 overflow-hidden">
            <WorkspaceBreadcrumbItem>
              <Link to="/company" className="hover:text-foreground">
                <T>Companies</T>
              </Link>
            </WorkspaceBreadcrumbItem>
            <WorkspaceBreadcrumbSeparator />
            <WorkspaceBreadcrumbItem current>
              <span className="inline-flex min-w-0 items-center gap-2">
                <ProjectFavicon project={company} className="size-4 shrink-0" />
                <h1 className="truncate">{company.displayName}</h1>
              </span>
            </WorkspaceBreadcrumbItem>
          </WorkspaceBreadcrumb>
          <div className="ms-auto flex shrink-0 items-center gap-1.5">
            {isMarkedCompany ? (
              <Button size="xs" variant="outline" onClick={() => openAddDialog("create")}>
                <FolderPlusIcon className="size-3.5" aria-hidden />
                <span className="max-sm:sr-only">
                  <T>New project</T>
                </span>
              </Button>
            ) : (
              <Button
                size="xs"
                variant="outline"
                onClick={() => void promoteProjectToCompany(company, { open: false })}
              >
                <BuildingIcon className="size-3.5" aria-hidden />
                <T>Set as company</T>
              </Button>
            )}
            <Button
              size="xs"
              variant="ghost"
              aria-label={gt`Company settings`}
              onClick={() =>
                void navigate({
                  to: "/settings/company",
                  search: { project: company.projectKey, machine: undefined, checkout: undefined },
                })
              }
            >
              <SettingsIcon className="size-3.5" aria-hidden />
              <span className="max-sm:sr-only">
                <T>Settings</T>
              </span>
            </Button>
          </div>
        </div>
      </WorkspacePageHeader>

      <div className="shrink-0 border-b border-border/60 bg-background px-6">
        <div
          role="tablist"
          aria-label={gt`Company sections`}
          className="mx-auto flex max-w-5xl gap-5"
        >
          {(
            [
              { id: "overview", label: gt`Overview` },
              { id: "operations", label: gt`Team & Ops` },
              { id: "brain", label: gt`Brain` },
            ] as const
          ).map((item) => {
            const active = tab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setTab(item.id)}
                className={cn(
                  "relative cursor-pointer py-2.5 text-sm font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                  active
                    ? "text-foreground after:absolute after:inset-x-0 after:bottom-0 after:h-0.5 after:bg-foreground"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                {item.label}
              </button>
            );
          })}
        </div>
      </div>

      <div className="topbar-scroll-fade scrollbar-gutter-both min-h-0 flex-1 overflow-y-auto">
        <WorkspacePageContainer width="expanded">
          {tab === "overview" ? (
            <CompanyOverviewTab
              entry={entry}
              isMarkedCompany={isMarkedCompany}
              onAddProject={() => openAddDialog("create")}
              onLinkCodebase={() => openAddDialog("codebase")}
            />
          ) : tab === "operations" ? (
            <CompanyOperationsTab entry={entry} />
          ) : (
            <CompanyBrainTab primary={primary} />
          )}
        </WorkspacePageContainer>
      </div>

      <AddCompanyProjectDialog
        open={addProjectOpen}
        onOpenChange={setAddProjectOpen}
        company={company}
        attachableProjects={attachableProjects}
        initialMode={addProjectMode}
      />
    </SidebarInset>
  );
}

function CompanyOverviewTab(props: {
  readonly entry: CompanyWorkspaceEntry;
  readonly isMarkedCompany: boolean;
  readonly onAddProject: () => void;
  readonly onLinkCodebase: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();
  const { entry } = props;
  const primary = companyProjectOf(entry.company);
  const codebaseProject = entry.codebase ? companyProjectOf(entry.codebase) : null;
  const brain = useCompanyBrainFile(primary);
  const hasCompanyBrain = brain.contents !== null;
  const startWorkThread = useStartWorkThread();
  const handleNewThread = useNewThreadHandler();
  const { unlinkCodebase, detachProjectFromCompany } = useCompanyActions();

  const [showAllPresets, setShowAllPresets] = useState(false);
  const [showAllThreads, setShowAllThreads] = useState(false);

  const allThreads = useThreadShells()
    .filter(
      (thread) =>
        thread.archivedAt === null &&
        entry.allMemberKeys.has(`${thread.environmentId}:${thread.projectId}`),
    )
    .toSorted((left, right) => right.updatedAt.localeCompare(left.updatedAt));

  const projectNameByMemberKey = new Map<string, string>();
  for (const group of entry.allGroups) {
    for (const member of group.memberProjects) {
      projectNameByMemberKey.set(`${member.environmentId}:${member.id}`, group.displayName);
    }
  }

  const threadCountFor = (group: SidebarProjectSnapshot) => {
    const keys = new Set(group.memberProjects.map((m) => `${m.environmentId}:${m.id}`));
    let count = 0;
    for (const thread of allThreads) {
      if (keys.has(`${thread.environmentId}:${thread.projectId}`)) count += 1;
    }
    return count;
  };

  const providerEntries = useProviderEntryByEnvironmentAndInstanceId();

  const startPreset = (preset: (typeof WORK_TASK_PRESETS)[number]) => {
    const targetProject =
      preset.id === "code" && codebaseProject !== null ? codebaseProject : primary;
    void startWorkThread(
      targetProject,
      buildWorkTaskPrompt(preset, hasCompanyBrain),
      preset.target,
    );
  };

  const openNewThreadIn = (group: SidebarProjectSnapshot) => {
    const target = companyProjectOf(group);
    void handleNewThread(scopeProjectRef(target.environmentId, target.id));
  };

  const primaryPresets = WORK_TASK_PRESETS.filter((preset) => PRIMARY_PRESET_IDS.has(preset.id));
  const extraPresets = WORK_TASK_PRESETS.filter((preset) => !PRIMARY_PRESET_IDS.has(preset.id));
  const visiblePresets = showAllPresets ? WORK_TASK_PRESETS : primaryPresets;
  const visibleThreads = showAllThreads ? allThreads : allThreads.slice(0, RECENT_THREAD_LIMIT);

  return (
    <div className="flex flex-col gap-8">
      {/* Codebase & Projects */}
      <div className="grid gap-4 lg:grid-cols-5">
        <section
          aria-labelledby="company-codebase-heading"
          className="flex flex-col gap-2.5 lg:col-span-2"
        >
          <div className="flex items-center justify-between gap-2">
            <h2
              id="company-codebase-heading"
              className="text-xs font-medium uppercase tracking-wider text-muted-foreground"
            >
              <T>Codebase</T>
            </h2>
            {entry.codebase ? (
              <div className="flex items-center gap-1">
                <Button size="xs" variant="ghost" onClick={props.onLinkCodebase}>
                  <T>Change</T>
                </Button>
                <Button
                  size="icon-xs"
                  variant="ghost"
                  aria-label={gt`Unlink codebase`}
                  onClick={() => void unlinkCodebase(entry.company, entry.codebase)}
                >
                  <UnlinkIcon className="size-3.5" aria-hidden />
                </Button>
              </div>
            ) : null}
          </div>

          {entry.codebase ? (
            <div className="flex flex-1 flex-col justify-between gap-3 rounded-xl border border-border/70 bg-card p-4">
              <div className="flex items-start gap-3">
                <ProjectFavicon project={entry.codebase} className="mt-0.5 size-5 shrink-0" />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <span className="truncate text-sm font-semibold">
                      {entry.codebase.displayName}
                    </span>
                    <Badge size="sm" variant="secondary">
                      <T>Primary</T>
                    </Badge>
                  </div>
                  <p className="mt-0.5 truncate text-xs text-muted-foreground">
                    {entry.codebase.workspaceRoot}
                  </p>
                </div>
              </div>
              <div className="flex items-center justify-between gap-2 pt-1">
                <span className="text-xs text-muted-foreground">
                  {gt`${plural(
                    { count: threadCountFor(entry.codebase) },
                    {
                      one: part`${{ count: threadCountFor(entry.codebase) }} active thread`,
                      other: part`${{ count: threadCountFor(entry.codebase) }} active threads`,
                    },
                  )}`}
                </span>
                <Button size="xs" onClick={() => openNewThreadIn(entry.codebase!)}>
                  <Code2Icon className="size-3.5" aria-hidden />
                  <T>Code</T>
                </Button>
              </div>
            </div>
          ) : (
            <div className="flex flex-1 flex-col items-start justify-between gap-3 rounded-xl border border-dashed border-border/70 bg-card/40 p-4">
              <div className="flex flex-col gap-1">
                <span className="text-sm font-medium">
                  <T>No codebase linked</T>
                </span>
                <p className="text-xs text-muted-foreground">
                  <T>
                    Link your main repository so coding tasks work there while sharing this
                    company's brain.
                  </T>
                </p>
              </div>
              <Button size="xs" variant="outline" onClick={props.onLinkCodebase}>
                <Link2Icon className="size-3.5" aria-hidden />
                <T>Link codebase</T>
              </Button>
            </div>
          )}
        </section>

        <section
          aria-labelledby="company-projects-heading"
          className="flex flex-col gap-2.5 lg:col-span-3"
        >
          <div className="flex items-center justify-between gap-2">
            <h2
              id="company-projects-heading"
              className="text-xs font-medium uppercase tracking-wider text-muted-foreground"
            >
              <T>Projects</T>
              {entry.projects.length > 0 ? ` · ${entry.projects.length}` : ""}
            </h2>
            {props.isMarkedCompany ? (
              <Button size="xs" variant="ghost" onClick={props.onAddProject}>
                <PlusIcon className="size-3.5" aria-hidden />
                <T>Add project</T>
              </Button>
            ) : null}
          </div>

          {entry.projects.length === 0 ? (
            <div className="flex flex-1 flex-col items-start justify-between gap-3 rounded-xl border border-dashed border-border/70 bg-card/40 p-4">
              <div className="flex flex-col gap-1">
                <span className="text-sm font-medium">
                  <T>No projects yet</T>
                </span>
                <p className="text-xs text-muted-foreground">
                  <T>
                    Organize launches, marketing, sales, operations, or secondary repositories as
                    projects inside this company.
                  </T>
                </p>
              </div>
              {props.isMarkedCompany ? (
                <Button size="xs" variant="outline" onClick={props.onAddProject}>
                  <FolderPlusIcon className="size-3.5" aria-hidden />
                  <T>Create or link project</T>
                </Button>
              ) : null}
            </div>
          ) : (
            <div className="grid gap-2.5 sm:grid-cols-2">
              {entry.projects.map((project) => {
                const count = threadCountFor(project);
                return (
                  <div
                    key={project.projectKey}
                    className="flex flex-col justify-between gap-2.5 rounded-xl border border-border/70 bg-card p-3.5"
                  >
                    <div className="flex items-start gap-2.5">
                      <ProjectFavicon project={project} className="mt-0.5 size-4 shrink-0" />
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-sm font-medium">{project.displayName}</div>
                        <div className="text-xs text-muted-foreground">
                          {gt`${plural(
                            { count },
                            {
                              one: part`${{ count }} active thread`,
                              other: part`${{ count }} active threads`,
                            },
                          )}`}
                        </div>
                      </div>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <Button
                        size="xs"
                        variant="ghost"
                        onClick={() => void detachProjectFromCompany(project)}
                      >
                        <T>Remove</T>
                      </Button>
                      <Button size="xs" variant="outline" onClick={() => openNewThreadIn(project)}>
                        <PlusIcon className="size-3" aria-hidden />
                        <T>New thread</T>
                      </Button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      </div>

      {/* Quick Start */}
      <section aria-labelledby="company-quick-start" className="flex flex-col gap-2.5">
        <div className="flex items-center justify-between gap-2">
          <h2
            id="company-quick-start"
            className="text-xs font-medium uppercase tracking-wider text-muted-foreground"
          >
            <T>Start work</T>
          </h2>
          {extraPresets.length > 0 ? (
            <Button size="xs" variant="ghost" onClick={() => setShowAllPresets((prev) => !prev)}>
              <ChevronDownIcon
                className={cn("size-3.5 transition-transform", showAllPresets && "rotate-180")}
                aria-hidden
              />
              {showAllPresets ? <T>Show fewer</T> : <T>More workflows</T>}
            </Button>
          ) : null}
        </div>
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-5">
          {visiblePresets.map((preset) => (
            <button
              key={preset.id}
              type="button"
              onClick={() => startPreset(preset)}
              className="flex cursor-pointer flex-col items-start gap-1 rounded-xl border border-border/60 bg-card/70 px-3.5 py-2.5 text-left transition-colors outline-none hover:border-border hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            >
              <span className="text-sm font-medium">{messages(preset.label)}</span>
              <span className="line-clamp-2 text-xs text-muted-foreground">
                {preset.id === "code" && entry.codebase
                  ? gt`In ${{ codebase: entry.codebase.displayName }}`
                  : messages(preset.description)}
              </span>
            </button>
          ))}
        </div>
      </section>

      {/* Active Work across Company + Codebase + Projects */}
      <section aria-labelledby="company-active-work" className="flex flex-col gap-2.5">
        <div className="flex items-center justify-between gap-2">
          <h2
            id="company-active-work"
            className="text-xs font-medium uppercase tracking-wider text-muted-foreground"
          >
            <T>Recent work</T>
            {allThreads.length > 0 ? ` · ${allThreads.length}` : ""}
          </h2>
          <Button size="xs" variant="outline" onClick={() => openNewThreadIn(entry.company)}>
            <PlusIcon className="size-3.5" aria-hidden />
            <T>New company thread</T>
          </Button>
        </div>

        {allThreads.length === 0 ? (
          <div className="rounded-xl border border-border/60 bg-card/50 px-4 py-6 text-center text-sm text-muted-foreground">
            <T>No active threads in this company yet. Pick a workflow above or start a thread.</T>
          </div>
        ) : (
          <div className="flex flex-col gap-2">
            <ul className="flex flex-col rounded-xl border border-border/60 bg-card p-1.5">
              {visibleThreads.map((thread) => {
                const instanceId =
                  thread.runtime?.providerInstanceId ?? thread.modelSelection.instanceId;
                const providerEntry = providerEntries.get(`${thread.environmentId}:${instanceId}`);
                const sourceName = projectNameByMemberKey.get(
                  `${thread.environmentId}:${thread.projectId}`,
                );
                return (
                  <li key={`${thread.environmentId}:${thread.id}`}>
                    <button
                      type="button"
                      onClick={() =>
                        void navigate({
                          to: "/$environmentId/$threadId",
                          params: buildThreadRouteParams(
                            scopeThreadRef(thread.environmentId, thread.id),
                          ),
                        })
                      }
                      className="flex h-9 w-full cursor-pointer items-center gap-2.5 rounded-lg px-2 text-left text-sm outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                    >
                      <ThreadRowLeadingStatus thread={thread} />
                      {providerEntry ? (
                        <ProviderInstanceIcon
                          driverKind={providerEntry.driverKind as ProviderDriverKind}
                          displayName={providerEntry.displayName}
                          accentColor={providerEntry.accentColor}
                          className="size-3.5 shrink-0"
                        />
                      ) : null}
                      <span className="min-w-0 flex-1 truncate">{thread.title}</span>
                      {sourceName && sourceName !== entry.company.displayName ? (
                        <span className="shrink-0">
                          <Badge size="sm" variant="secondary">
                            {sourceName}
                          </Badge>
                        </span>
                      ) : null}
                      <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                        {formatRelativeTimeLabel(thread.updatedAt)}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
            {allThreads.length > RECENT_THREAD_LIMIT ? (
              <div className="flex justify-start">
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={() => setShowAllThreads((prev) => !prev)}
                >
                  {showAllThreads
                    ? gt`Show fewer`
                    : gt`Show all ${{ count: allThreads.length }} threads`}
                </Button>
              </div>
            ) : null}
          </div>
        )}
      </section>
    </div>
  );
}

function CompanyOperationsTab(props: { readonly entry: CompanyWorkspaceEntry }) {
  const primary = companyProjectOf(props.entry.company);
  const canReadChannels = useEnvironmentScope(primary.environmentId, AuthFilesystemReadScope);
  const startWorkThread = useStartWorkThread();

  return (
    <div className="flex flex-col gap-8">
      {canReadChannels ? (
        <CompanyTeamSection environmentId={primary.environmentId} projectId={primary.id} />
      ) : null}
      <CompanyRoutinesSection environmentId={primary.environmentId} projectId={primary.id} />
      {canReadChannels ? (
        <CompanyChannelOps
          environmentId={primary.environmentId}
          projectId={primary.id}
          onAskAgent={(agent, prompt) =>
            void startWorkThread(primary, prompt, { kind: "bridge", agent })
          }
        />
      ) : null}
      {canReadChannels ? (
        <CompanyActivitySection environmentId={primary.environmentId} projectId={primary.id} />
      ) : null}
    </div>
  );
}

function CompanyChannelOps(props: {
  readonly environmentId: SidebarProjectSnapshot["environmentId"];
  readonly projectId: ProjectId;
  readonly onAskAgent: (agent: BridgeAgent, prompt: string) => void;
}) {
  const target = { environmentId: props.environmentId, input: { projectId: props.projectId } };
  const accountsResult = useAtomValue(companyChannelEnvironment.accounts(target));
  const outboxResult = useAtomValue(companyChannelEnvironment.outbox(target));
  const providers = useAtomValue(environmentPresentations.providersByEnvironmentAtom).get(
    props.environmentId,
  );
  const [editingDraft, setEditingDraft] = useState<CompanyDraft | null>(null);
  const accounts = AsyncResult.getOrElse(accountsResult, () => null)?.accounts ?? [];
  const outboxError =
    outboxResult._tag === "Failure" ? channelFailure(outboxResult.cause).message : null;

  return (
    <>
      <CompanyInboxSection
        environmentId={props.environmentId}
        projectId={props.projectId}
        accounts={accounts}
        agents={connectedBridgeAgents(providers ?? [])}
        onAskAgent={props.onAskAgent}
        onDraftCreated={setEditingDraft}
      />
      <CompanyOutboxSection
        environmentId={props.environmentId}
        projectId={props.projectId}
        accounts={accounts}
        outbox={AsyncResult.getOrElse(outboxResult, () => null)}
        error={outboxError}
        editing={editingDraft}
        onEdit={setEditingDraft}
      />
    </>
  );
}

function CompanyBrainTab(props: { readonly primary: ReturnType<typeof companyProjectOf> }) {
  const { primary } = props;
  const brain = useCompanyBrainFile(primary);
  const canReadChannels = useEnvironmentScope(primary.environmentId, AuthFilesystemReadScope);

  return (
    <div className="flex flex-col gap-6">
      <div className="flex items-center gap-2">
        <h2 className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
          <T>Company brain</T>
        </h2>
        <span className="text-xs text-muted-foreground">{COMPANY_DIR}/</span>
      </div>
      {canReadChannels ? <CompanyBrainSetup project={primary} /> : null}
      {canReadChannels ? (
        <CompanyBrainRecordsSection environmentId={primary.environmentId} projectId={primary.id} />
      ) : null}
      {brain.contents !== null ? (
        <div
          className={cn(
            "rounded-xl border border-border/60 bg-card px-4 py-3",
            brain.contents.trim().length === 0 && "text-muted-foreground",
          )}
        >
          <ChatMarkdown
            text={brain.contents}
            cwd={primary.workspaceRoot}
            environmentId={primary.environmentId}
          />
        </div>
      ) : null}
    </div>
  );
}

export function CompaniesDirectoryPage() {
  const gt = useGT();
  const navigate = useNavigate();
  const groups = useSettingsProjectGroups();
  const hierarchy = resolveCompanyHierarchy(groups);
  const { promoteProjectToCompany } = useCompanyActions();
  const [createOpen, setCreateOpen] = useState(false);

  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <WorkspacePageHeader electron={isElectron} className="bg-background">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <WorkspaceBreadcrumb ariaLabel={gt`Companies`} className="overflow-hidden">
            <WorkspaceBreadcrumbItem current>
              <h1 className="truncate">
                <T>Companies</T>
              </h1>
            </WorkspaceBreadcrumbItem>
          </WorkspaceBreadcrumb>
          <div className="ms-auto flex shrink-0 items-center gap-1.5">
            <Button size="xs" onClick={() => setCreateOpen(true)}>
              <PlusIcon className="size-3.5" aria-hidden />
              <T>New company</T>
            </Button>
          </div>
        </div>
      </WorkspacePageHeader>

      <div className="topbar-scroll-fade scrollbar-gutter-both min-h-0 flex-1 overflow-y-auto">
        <WorkspacePageContainer width="expanded">
          {hierarchy.companies.length === 0 ? (
            <div className="flex flex-col gap-6">
              <Empty>
                <EmptyHeader>
                  <EmptyTitle>
                    <T>Run your whole company from T4</T>
                  </EmptyTitle>
                  <EmptyDescription>
                    <T>
                      Create a company workspace to group its codebase, projects, brain, and team in
                      one place.
                    </T>
                  </EmptyDescription>
                </EmptyHeader>
                <Button size="sm" onClick={() => setCreateOpen(true)}>
                  <BuildingIcon className="size-4" aria-hidden />
                  <T>Create your first company</T>
                </Button>
              </Empty>

              {hierarchy.standaloneProjects.length > 0 ? (
                <section className="flex flex-col gap-2.5">
                  <h2 className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
                    <T>Or promote an existing project</T>
                  </h2>
                  <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                    {hierarchy.standaloneProjects.map((project) => (
                      <div
                        key={project.projectKey}
                        className="flex items-center gap-2.5 rounded-xl border border-border/60 bg-card px-3.5 py-2.5"
                      >
                        <ProjectFavicon project={project} className="size-4 shrink-0" />
                        <span className="min-w-0 flex-1 truncate text-sm font-medium">
                          {project.displayName}
                        </span>
                        <Button
                          size="xs"
                          variant="outline"
                          onClick={() => void promoteProjectToCompany(project)}
                        >
                          <T>Set as company</T>
                        </Button>
                      </div>
                    ))}
                  </div>
                </section>
              ) : null}
            </div>
          ) : (
            <div className="flex flex-col gap-8">
              <section className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                {hierarchy.companies.map((entry) => (
                  <button
                    key={entry.company.projectKey}
                    type="button"
                    onClick={() => {
                      setActiveCompanyKey(entry.company.projectKey);
                      void navigate({
                        to: "/company/$projectKey",
                        params: { projectKey: entry.company.projectKey },
                      });
                    }}
                    className="flex cursor-pointer flex-col items-start gap-3 rounded-xl border border-border/70 bg-card p-4 text-left transition-colors outline-none hover:border-border hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  >
                    <div className="flex w-full items-center gap-2.5">
                      <ProjectFavicon project={entry.company} className="size-5 shrink-0" />
                      <span className="min-w-0 flex-1 truncate text-base font-semibold">
                        {entry.company.displayName}
                      </span>
                    </div>
                    <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                      {entry.codebase ? (
                        <span className="inline-flex items-center gap-1">
                          <Code2Icon className="size-3.5" aria-hidden />
                          {entry.codebase.displayName}
                        </span>
                      ) : null}
                      <span className="inline-flex items-center gap-1">
                        <FolderIcon className="size-3.5" aria-hidden />
                        {gt`${plural(
                          { count: entry.projects.length },
                          {
                            one: part`${{ count: entry.projects.length }} project`,
                            other: part`${{ count: entry.projects.length }} projects`,
                          },
                        )}`}
                      </span>
                    </div>
                  </button>
                ))}
              </section>

              {hierarchy.standaloneProjects.length > 0 ? (
                <section className="flex flex-col gap-2.5">
                  <h2 className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
                    <T>Standalone projects</T>
                  </h2>
                  <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                    {hierarchy.standaloneProjects.map((project) => (
                      <div
                        key={project.projectKey}
                        className="flex items-center gap-2.5 rounded-xl border border-border/60 bg-card/70 px-3.5 py-2.5"
                      >
                        <ProjectFavicon project={project} className="size-4 shrink-0" />
                        <span className="min-w-0 flex-1 truncate text-sm font-medium">
                          {project.displayName}
                        </span>
                        <Button
                          size="xs"
                          variant="ghost"
                          onClick={() => void promoteProjectToCompany(project)}
                        >
                          <T>Make company</T>
                        </Button>
                      </div>
                    ))}
                  </div>
                </section>
              ) : null}
            </div>
          )}
        </WorkspacePageContainer>
      </div>

      <CreateCompanyDialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        candidateCodebases={hierarchy.standaloneProjects}
      />
    </SidebarInset>
  );
}
