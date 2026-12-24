import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { CompanyDraft } from "@t3tools/contracts/companyChannels";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import { AuthFilesystemReadScope, AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { pickModelSelection } from "@t3tools/shared/model";
import { useAtomValue } from "@effect/atom-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Schema from "effect/Schema";
import { T, useGT, useMessages, plural, part } from "gt-react";
import {
  ArrowLeftIcon,
  BuildingIcon,
  CheckCircle2Icon,
  CircleIcon,
  Code2Icon,
  FolderIcon,
  FolderPlusIcon,
  Link2Icon,
  PlusIcon,
  SquarePenIcon,
  UnlinkIcon,
  XIcon,
} from "lucide-react";
import { useState } from "react";

import {
  isCompanyGroup,
  resolveCompanyHierarchy,
  setActiveCompanyKey,
  type CompanyWorkspaceEntry,
} from "~/companyWorkspace";
import { useCompanyActions } from "~/hooks/useCompanyActions";
import { useNewThreadHandler } from "~/hooks/useHandleNewThread";
import { readLocalStorageValue, writeLocalStorageValue } from "~/hooks/useLocalStorage";
import { useEnvironmentSettings } from "~/hooks/useSettings";
import { cn } from "~/lib/utils";
import { getCustomModelOptionsByInstance } from "~/modelSelection";
import { providerInstanceEntriesFor } from "~/providerInstances";
import type { SidebarProjectSnapshot } from "~/sidebarProjectGrouping";
import { companyChannelEnvironment } from "~/state/companyChannels";
import { useEnvironmentProviders } from "~/state/environments";
import { projectEnvironment } from "~/state/projects";
import { EMPTY_SERVER_PROVIDERS } from "~/state/server";
import { useEnvironmentScope } from "~/state/session";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import ChatMarkdown from "../ChatMarkdown";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { CompanyActivitySection } from "../companyHub/CompanyActivitySection";
import { CompanyBrainRecordsSection } from "../companyHub/CompanyBrainRecordsSection";
import { channelFailure } from "../companyHub/companyChannels.logic";
import { COMPANY_DIR } from "../companyHub/companyHub.logic";
import { CompanyMachinesSection } from "../companyHub/CompanyMachinesSection";
import { CompanyOutboxSection } from "../companyHub/CompanyOutboxSection";
import { CompanyPeopleSection } from "../companyHub/CompanyPeopleSection";
import { CompanyRoutinesSection } from "../companyHub/CompanyRoutinesSection";
import {
  CompanyAccountsSetup,
  CompanyBrainSetup,
  companyProjectOf,
  useCompanyBrainFile,
} from "../companyHub/CompanySetup";
import { CompanyTeamSection } from "../companyHub/CompanyTeamSection";
import {
  AddCompanyProjectDialog,
  CreateCompanyDialog,
} from "../companyHub/CompanyWorkspaceDialogs";
import { MuseCompanySection } from "../companyHub/MuseCompanySection";
import { ProjectFavicon } from "../ProjectFavicon";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { resolveDefaultModelSettingsPresentation } from "./ProjectDefaultsSettings.logic";
import {
  SETTINGS_PICKER_TRIGGER_CLASSNAME,
  SettingResetButton,
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { useSettingsProjectGroups } from "./useSettingsProjectGroups";

type CompanySettingsTab = "general" | "operations" | "brain";

export function CompanySettings() {
  const gt = useGT();
  const { search, selectScope } = useSettingsScope();
  const groups = useSettingsProjectGroups();
  const hierarchy = resolveCompanyHierarchy(groups);
  const { promoteProjectToCompany } = useCompanyActions();
  const [createOpen, setCreateOpen] = useState(false);

  const selectedEntry: CompanyWorkspaceEntry | null = search.project
    ? (hierarchy.byCompanyKey.get(search.project) ??
      hierarchy.ownerByProjectKey.get(search.project) ??
      (() => {
        const match = groups.find((candidate) => candidate.projectKey === search.project);
        if (!match) return null;
        return {
          company: match,
          codebase: null,
          projects: [],
          allGroups: [match],
          allProjectKeys: new Set([match.projectKey]),
          allMemberKeys: new Set(match.memberProjects.map((m) => `${m.environmentId}:${m.id}`)),
        };
      })())
    : null;

  if (selectedEntry) {
    return (
      <CompanyDetailSettings
        entry={selectedEntry}
        standaloneProjects={hierarchy.standaloneProjects}
        onBack={() => selectScope({ project: undefined, machine: undefined, checkout: undefined })}
      />
    );
  }

  return (
    <SettingsPageContainer className="gap-6">
      <SettingsSection
        title={gt`Companies`}
        headerAction={
          <Button size="xs" onClick={() => setCreateOpen(true)}>
            <PlusIcon className="size-3.5" aria-hidden />
            <T>New company</T>
          </Button>
        }
      >
        {hierarchy.companies.length === 0 ? (
          <SettingsRow
            title={gt`No companies yet`}
            description={gt`Create a company to organize its codebase, projects, brain, and team in one workspace.`}
            control={
              <Button size="sm" variant="outline" onClick={() => setCreateOpen(true)}>
                <BuildingIcon className="size-3.5" aria-hidden />
                <T>New company</T>
              </Button>
            }
          />
        ) : (
          hierarchy.companies.map((entry) => (
            <SettingsRow
              key={entry.company.projectKey}
              title={
                <span className="inline-flex items-center gap-2">
                  <ProjectFavicon project={entry.company} className="size-4 shrink-0" />
                  <span>{entry.company.displayName}</span>
                </span>
              }
              description={
                entry.codebase
                  ? `${entry.codebase.displayName} · ${gt`${plural(
                      { count: entry.projects.length },
                      {
                        one: part`${{ count: entry.projects.length }} project`,
                        other: part`${{ count: entry.projects.length }} projects`,
                      },
                    )}`}`
                  : gt`${plural(
                      { count: entry.projects.length },
                      {
                        one: part`${{ count: entry.projects.length }} project`,
                        other: part`${{ count: entry.projects.length }} projects`,
                      },
                    )}`
              }
              control={
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() => {
                    setActiveCompanyKey(entry.company.projectKey);
                    selectScope({
                      project: entry.company.projectKey,
                      machine: undefined,
                      checkout: undefined,
                    });
                  }}
                >
                  <T>Manage</T>
                </Button>
              }
            />
          ))
        )}
      </SettingsSection>

      {hierarchy.standaloneProjects.length > 0 ? (
        <SettingsSection title={gt`Promote an existing project`}>
          {hierarchy.standaloneProjects.map((project) => (
            <SettingsRow
              key={project.projectKey}
              title={
                <span className="inline-flex items-center gap-2">
                  <ProjectFavicon project={project} className="size-4 shrink-0" />
                  <span>{project.displayName}</span>
                </span>
              }
              description={project.workspaceRoot}
              control={
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() => void promoteProjectToCompany(project, { open: false })}
                >
                  <T>Set as company</T>
                </Button>
              }
            />
          ))}
        </SettingsSection>
      ) : null}

      <CreateCompanyDialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        candidateCodebases={hierarchy.standaloneProjects}
      />
    </SettingsPageContainer>
  );
}

function CompanyDetailSettings(props: {
  readonly entry: CompanyWorkspaceEntry;
  readonly standaloneProjects: ReadonlyArray<CompanyWorkspaceEntry["company"]>;
  readonly onBack: () => void;
}) {
  const gt = useGT();
  const handleNewThread = useNewThreadHandler();
  const { entry } = props;
  const company = entry.company;
  const primary = companyProjectOf(company);
  const canReadChannels = useEnvironmentScope(primary.environmentId, AuthFilesystemReadScope);
  const isMarkedCompany = isCompanyGroup(company);
  const {
    unlinkCodebase,
    detachProjectFromCompany,
    promoteProjectToCompany,
    demoteCompanyToProject,
  } = useCompanyActions();

  const [tab, setTab] = useState<CompanySettingsTab>("general");
  const [addProjectOpen, setAddProjectOpen] = useState(false);
  const [addProjectMode, setAddProjectMode] = useState<"create" | "attach" | "codebase">("create");

  const attachableProjects =
    addProjectMode === "codebase"
      ? [...entry.projects, ...props.standaloneProjects].filter(
          (candidate) => candidate.projectKey !== company.projectKey,
        )
      : props.standaloneProjects.filter((candidate) => candidate.projectKey !== company.projectKey);

  const startThreadIn = (group: SidebarProjectSnapshot) => {
    const target = companyProjectOf(group);
    void handleNewThread(scopeProjectRef(target.environmentId, target.id));
  };

  return (
    <SettingsPageContainer width="expanded" className="gap-6">
      <div className="flex flex-wrap items-center gap-2">
        <Button size="xs" variant="ghost" onClick={props.onBack}>
          <ArrowLeftIcon className="size-3.5" aria-hidden />
          <T>All companies</T>
        </Button>
        <span className="inline-flex min-w-0 items-center gap-2 text-sm font-semibold">
          <ProjectFavicon project={company} className="size-4 shrink-0" />
          <span className="truncate">{company.displayName}</span>
        </span>
        <div className="ms-auto flex items-center gap-1.5">
          <Button size="xs" variant="outline" onClick={() => startThreadIn(company)}>
            <SquarePenIcon className="size-3.5" aria-hidden />
            <T>New thread</T>
          </Button>
        </div>
      </div>

      <div
        role="tablist"
        aria-label={gt`Company settings sections`}
        className="flex items-center gap-1 border-b border-border/60 pb-2"
      >
        {(
          [
            { id: "general", label: gt`General` },
            { id: "operations", label: gt`Team & ops` },
            { id: "brain", label: gt`Brain` },
          ] as const
        ).map((item) => (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={tab === item.id}
            onClick={() => setTab(item.id)}
            className={cn(
              "cursor-pointer rounded-md px-3 py-1.5 text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
              tab === item.id
                ? "bg-accent text-foreground"
                : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
            )}
          >
            {item.label}
          </button>
        ))}
      </div>

      {tab === "general" ? (
        <>
          {isMarkedCompany ? (
            <CompanySetupChecklist
              entry={entry}
              onLinkCodebase={() => {
                setAddProjectMode("codebase");
                setAddProjectOpen(true);
              }}
              onOpenTab={setTab}
            />
          ) : null}

          <SettingsSection
            title={gt`Codebase & projects`}
            headerAction={
              isMarkedCompany ? (
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() => {
                    setAddProjectMode("create");
                    setAddProjectOpen(true);
                  }}
                >
                  <FolderPlusIcon className="size-3.5" aria-hidden />
                  <T>Add project</T>
                </Button>
              ) : null
            }
          >
            <SettingsRow
              title={
                <span className="inline-flex items-center gap-2">
                  <Code2Icon className="size-4 text-muted-foreground" aria-hidden />
                  <T>Primary codebase</T>
                </span>
              }
              description={
                entry.codebase
                  ? `${entry.codebase.displayName} · ${entry.codebase.workspaceRoot}`
                  : gt`Link the repository where coding tasks run for this company.`
              }
              control={
                entry.codebase ? (
                  <div className="flex items-center gap-1.5">
                    <Button
                      size="xs"
                      variant="outline"
                      onClick={() => startThreadIn(entry.codebase!)}
                    >
                      <T>New thread</T>
                    </Button>
                    <Button
                      size="xs"
                      variant="outline"
                      onClick={() => {
                        setAddProjectMode("codebase");
                        setAddProjectOpen(true);
                      }}
                    >
                      <T>Change</T>
                    </Button>
                    <Button
                      size="xs"
                      variant="ghost"
                      onClick={() => void unlinkCodebase(company, entry.codebase)}
                    >
                      <UnlinkIcon className="size-3.5" aria-hidden />
                      <T>Unlink</T>
                    </Button>
                  </div>
                ) : (
                  <Button
                    size="xs"
                    variant="outline"
                    onClick={() => {
                      setAddProjectMode("codebase");
                      setAddProjectOpen(true);
                    }}
                  >
                    <Link2Icon className="size-3.5" aria-hidden />
                    <T>Link codebase</T>
                  </Button>
                )
              }
            />

            {entry.projects.map((project) => (
              <SettingsRow
                key={project.projectKey}
                title={
                  <span className="inline-flex items-center gap-2">
                    <FolderIcon className="size-4 text-muted-foreground" aria-hidden />
                    <span>{project.displayName}</span>
                  </span>
                }
                description={project.workspaceRoot}
                control={
                  <div className="flex items-center gap-1.5">
                    <Button size="xs" variant="outline" onClick={() => startThreadIn(project)}>
                      <T>New thread</T>
                    </Button>
                    <Button
                      size="xs"
                      variant="ghost"
                      onClick={() => void detachProjectFromCompany(project)}
                    >
                      <T>Remove</T>
                    </Button>
                  </div>
                }
              />
            ))}
          </SettingsSection>

          <CompanyDefaultModelsSection entry={entry} />

          {canReadChannels ? <CompanyAccountsSetup project={primary} /> : null}
          {canReadChannels ? (
            <CompanyPeopleSection environmentId={primary.environmentId} projectId={primary.id} />
          ) : null}
          {canReadChannels ? (
            <CompanyMachinesSection environmentId={primary.environmentId} projectId={primary.id} />
          ) : null}
          <MuseCompanySection environmentId={primary.environmentId} projectId={primary.id} />

          <SettingsSection title={gt`Workspace type`}>
            <SettingsRow
              title={isMarkedCompany ? gt`Company workspace` : gt`Standalone project`}
              description={
                isMarkedCompany
                  ? gt`Convert back to a regular project without deleting any files or threads.`
                  : gt`Promote this project to a company so it can own a codebase and child projects.`
              }
              control={
                isMarkedCompany ? (
                  <Button
                    size="xs"
                    variant="outline"
                    onClick={() => {
                      void demoteCompanyToProject(company).then((ok) => {
                        if (ok) props.onBack();
                      });
                    }}
                  >
                    <T>Convert to project</T>
                  </Button>
                ) : (
                  <Button
                    size="xs"
                    variant="outline"
                    onClick={() => void promoteProjectToCompany(company, { open: false })}
                  >
                    <T>Set as company</T>
                  </Button>
                )
              }
            />
          </SettingsSection>
        </>
      ) : null}

      {tab === "operations" ? (
        <div className="flex flex-col gap-6">
          {canReadChannels ? (
            <CompanyTeamSection environmentId={primary.environmentId} projectId={primary.id} />
          ) : null}
          <CompanyRoutinesSection environmentId={primary.environmentId} projectId={primary.id} />
          {canReadChannels ? (
            <CompanySettingsOutbox environmentId={primary.environmentId} projectId={primary.id} />
          ) : null}
          {canReadChannels ? (
            <CompanyActivitySection environmentId={primary.environmentId} projectId={primary.id} />
          ) : null}
        </div>
      ) : null}

      {tab === "brain" ? <CompanySettingsBrain primary={primary} /> : null}

      <AddCompanyProjectDialog
        open={addProjectOpen}
        onOpenChange={setAddProjectOpen}
        company={company}
        attachableProjects={attachableProjects}
        initialMode={addProjectMode}
      />
    </SettingsPageContainer>
  );
}

function CompanySettingsOutbox(props: {
  readonly environmentId: SidebarProjectSnapshot["environmentId"];
  readonly projectId: ProjectId;
}) {
  const target = { environmentId: props.environmentId, input: { projectId: props.projectId } };
  const accountsResult = useAtomValue(companyChannelEnvironment.accounts(target));
  const outboxResult = useAtomValue(companyChannelEnvironment.outbox(target));
  const [editingDraft, setEditingDraft] = useState<CompanyDraft | null>(null);
  const accounts = AsyncResult.getOrElse(accountsResult, () => null)?.accounts ?? [];
  const outboxError =
    outboxResult._tag === "Failure" ? channelFailure(outboxResult.cause).message : null;

  return (
    <CompanyOutboxSection
      environmentId={props.environmentId}
      projectId={props.projectId}
      accounts={accounts}
      outbox={AsyncResult.getOrElse(outboxResult, () => null)}
      error={outboxError}
      editing={editingDraft}
      onEdit={setEditingDraft}
    />
  );
}

function CompanySettingsBrain(props: { readonly primary: ReturnType<typeof companyProjectOf> }) {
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

const DismissedChecklistsSchema = Schema.Array(Schema.String);
const DISMISSED_CHECKLISTS_KEY = "t3code:company-setup-checklist:dismissed";

function CompanySetupChecklist(props: {
  readonly entry: CompanyWorkspaceEntry;
  readonly onLinkCodebase: () => void;
  readonly onOpenTab: (tab: CompanySettingsTab) => void;
}) {
  const gt = useGT();
  const { entry } = props;
  const companyKey = entry.company.projectKey;
  const [dismissedKeys, setDismissedKeys] = useState<readonly string[]>(() =>
    readLocalStorageValue(DISMISSED_CHECKLISTS_KEY, [], DismissedChecklistsSchema),
  );
  const companyMember = companyProjectOf(entry.company);
  const codebaseMember = entry.codebase ? companyProjectOf(entry.codebase) : null;
  const hasCodebase = entry.codebase !== null;
  const hasDefaultModel =
    companyMember.defaultModelSelection !== null ||
    (codebaseMember?.defaultModelSelection ?? null) !== null;

  if (dismissedKeys.includes(companyKey) || (hasCodebase && hasDefaultModel)) {
    return null;
  }

  const dismiss = () => {
    const next = [...dismissedKeys, companyKey];
    setDismissedKeys(next);
    writeLocalStorageValue(DISMISSED_CHECKLISTS_KEY, next, [], DismissedChecklistsSchema);
  };

  return (
    <div className="rounded-xl border border-border/70 bg-card/60 p-4">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h3 className="text-sm font-medium text-foreground">
            <T>Finish setting up your company</T>
          </h3>
          <p className="mt-0.5 text-xs text-muted-foreground">
            <T>Connect your codebase, preferred models, and shared company brain.</T>
          </p>
        </div>
        <Button
          size="icon-xs"
          variant="ghost-muted"
          aria-label={gt`Dismiss setup checklist`}
          onClick={dismiss}
        >
          <XIcon className="size-3.5" aria-hidden />
        </Button>
      </div>
      <div className="mt-3 flex flex-col gap-2 text-xs">
        <div className="flex items-center justify-between gap-2">
          <span className="inline-flex items-center gap-2 text-foreground">
            {hasCodebase ? (
              <CheckCircle2Icon className="size-3.5 text-success" aria-hidden />
            ) : (
              <CircleIcon className="size-3.5 text-muted-foreground" aria-hidden />
            )}
            <T>Link primary codebase</T>
          </span>
          {!hasCodebase ? (
            <Button size="xs" variant="outline" onClick={props.onLinkCodebase}>
              <T>Link</T>
            </Button>
          ) : null}
        </div>
        <div className="flex items-center justify-between gap-2">
          <span className="inline-flex items-center gap-2 text-foreground">
            {hasDefaultModel ? (
              <CheckCircle2Icon className="size-3.5 text-success" aria-hidden />
            ) : (
              <CircleIcon className="size-3.5 text-muted-foreground" aria-hidden />
            )}
            <T>Pick default models for general and coding threads</T>
          </span>
        </div>
        <div className="flex items-center justify-between gap-2">
          <span className="inline-flex items-center gap-2 text-foreground">
            <CircleIcon className="size-3.5 text-muted-foreground" aria-hidden />
            <T>Set up Team, Muse, and shared Company Brain</T>
          </span>
          <div className="flex items-center gap-1.5">
            <Button size="xs" variant="ghost" onClick={() => props.onOpenTab("operations")}>
              <T>Team & ops</T>
            </Button>
            <Button size="xs" variant="ghost" onClick={() => props.onOpenTab("brain")}>
              <T>Brain</T>
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}

function CompanyDefaultModelsSection(props: { readonly entry: CompanyWorkspaceEntry }) {
  const gt = useGT();
  const { entry } = props;
  const companyMember = companyProjectOf(entry.company);
  const codebaseMember = entry.codebase ? companyProjectOf(entry.codebase) : null;

  return (
    <SettingsSection title={gt`Default models`}>
      <ProjectDefaultModelRow
        project={companyMember}
        title={gt`Company & projects`}
        description={gt`Default model for general company threads and child projects unless overridden.`}
      />
      {codebaseMember ? (
        <ProjectDefaultModelRow
          project={codebaseMember}
          title={gt`Primary codebase`}
          description={gt`Default model for coding threads in ${entry.codebase!.displayName}.`}
        />
      ) : null}
    </SettingsSection>
  );
}

function ProjectDefaultModelRow(props: {
  readonly project: ReturnType<typeof companyProjectOf>;
  readonly title: string;
  readonly description: string;
}) {
  const gt = useGT();
  const m = useMessages();
  const settings = useEnvironmentSettings(props.project.environmentId);
  const providersByEnvironment = useEnvironmentProviders();
  const updateProject = useOrchestrationCommand(projectEnvironment.update, {
    reportFailure: false,
  });
  const canEdit = useEnvironmentScope(props.project.environmentId, AuthOrchestrationOperateScope);
  const providers =
    providersByEnvironment.get(props.project.environmentId) ?? EMPTY_SERVER_PROVIDERS;
  const entries = providerInstanceEntriesFor(providers, settings, props.project.id);
  const effectiveSettings = {
    ...settings,
    defaultModelSelection: props.project.defaultModelSelection ?? settings.defaultModelSelection,
  };
  const presentation = resolveDefaultModelSettingsPresentation(
    {
      entries,
      providers,
      settings: effectiveSettings,
      projectId: props.project.id,
    },
    m,
  );
  const selection = presentation.selection;
  const modelOptions = getCustomModelOptionsByInstance(
    effectiveSettings,
    providers,
    selection?.instanceId,
    selection?.model,
  );

  const saveModel = (next: ModelSelection | null) => {
    void updateProject({
      environmentId: props.project.environmentId,
      input: {
        projectId: props.project.id,
        defaultModelSelection: next,
      },
    }).then((result) => {
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add({
          type: "error",
          title: gt`Could not save default model`,
          description: error instanceof Error ? error.message : undefined,
        });
      }
    });
  };

  return (
    <SettingsRow
      title={props.title}
      description={props.description}
      resetAction={
        props.project.defaultModelSelection !== null && canEdit ? (
          <SettingResetButton
            ariaLabel={gt`Reset default model to global default`}
            onClick={() => saveModel(null)}
          />
        ) : null
      }
      control={
        selection ? (
          <ProviderModelPicker
            environmentId={props.project.environmentId}
            activeInstanceId={selection.instanceId}
            model={selection.model}
            lockedProvider={null}
            instanceEntries={entries}
            modelOptionsByInstance={modelOptions}
            triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
            disabled={!canEdit}
            onInstanceModelChange={(instanceId, model) =>
              saveModel(pickModelSelection(props.project.defaultModelSelection, instanceId, model))
            }
          />
        ) : (
          <span className="text-xs text-muted-foreground">
            <T>No models available</T>
          </span>
        )
      }
    />
  );
}
