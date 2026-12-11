import { useAuth } from "@clerk/react";
import { useAtomValue } from "@effect/atom-react";
import type {
  AgentSessionProjectCandidate,
  EnvironmentId,
  HostPrerequisite,
  ModelSelection,
  ProjectId,
  ProviderInstanceId,
  ScopedProjectRef,
  ServerConfig,
  ServerProvider,
} from "@t3tools/contracts";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { resolveProviderInstanceDisplayName as agentName } from "@t3tools/client-runtime/state/provider-instance-display";
import {
  FREE_START_IDLE,
  freeModelsUnavailable,
  freeStartModel,
  freeStartProvider,
  freeStartTransition,
  HOST_PREREQUISITE_NAMES,
  installBlockedBy,
  isProviderReadyForPrompt,
  type FreeStartState,
} from "@t3tools/client-runtime/state/first-agent";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AgentSessionSource,
  AuthProvidersManageScope,
  AuthRelayReadScope,
  AuthRelayWriteScope,
  AuthTerminalOperateScope,
  CommandId,
  AuthOrchestrationOperateScope,
  isManagedDriverAllowed,
  ProviderDriverKind,
  ThreadId,
  withProviderUsageAccess,
} from "@t3tools/contracts";
import { Link, useBlocker } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import {
  CheckIcon,
  ChevronDownIcon,
  CopyIcon,
  ChevronRightIcon,
  FolderSearchIcon,
  PlusIcon,
  SmartphoneIcon,
  TerminalIcon,
  WrenchIcon,
} from "lucide-react";
import { msg, T, useGT, useLocale, useMessages, Var, plural, part } from "gt-react";
import { useEffect, useEffectEvent, useReducer, useRef, useState, type ReactNode } from "react";

import { TYPOGRAPHY_ADVANCED_STORAGE_KEY } from "../../appearanceFonts";
import { MOBILE_APP_URL } from "../../branding";
import { isElectron } from "../../env";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { usePersistEnvironmentProviderInstanceMutation } from "../../hooks/useSettings";
import { useCloudLinkState } from "../../cloud/cloudLinkState";
import { hasCloudPublicConfig } from "../../cloud/publicConfig";
import { PRIVACY_POLICY_URL } from "../../legalLinks";
import { workspaceAreaProps } from "../../lib/workspaceFocus";
import { retryClerkLoad, useClerkLoadFailed } from "../clerk/clerkLoadFailure";
import { useT3ConnectAuthPrompt } from "../clerk/useT3ConnectAuthPrompt";
import { completeOnboarding } from "../../onboarding/firstRun";
import {
  groupOnboardingProjects,
  partitionOnboardingProjects,
  onboardingProjectKey,
  resolveOnboardingLandingProject,
  isNewOnboardingProject,
  resolveOnboardingProjectId,
  type OnboardingProjectGroup,
  splitOnboardingProjectPath,
} from "../../onboarding/projectImport.logic";
import {
  resolveOnboardingProviderInstallCommand,
  resolveOnboardingProviderLoginCommand,
} from "../../onboarding/providerReadiness.logic";
import {
  groupWelcomeAgents,
  isBrokenVersion,
  turnedOnInstance,
  welcomeAgentState,
  welcomeOffersPhone,
} from "../../onboarding/welcomePage.logic";
import {
  openSetupAgent,
  setUpInstance,
  welcomeSetupStep,
  type WelcomeSetupStep,
} from "../../onboarding/welcomeSetup.logic";
import {
  StoredWelcomeImportSelection,
  type WelcomeImportSelection,
  welcomeImportSelectionKey,
} from "../../onboarding/welcomeState";
import { newProjectId, randomUUID } from "../../lib/utils";
import { agentSessionImport } from "../../state/agentSessions";
import { readProjects, useProjects, waitForProject } from "../../state/entities";
import { useEnvironments, usePrimaryEnvironmentId } from "../../state/environments";
import {
  managedInstanceLocks,
  managedTelemetryOffMessage,
  useManagedPolicy,
} from "../../state/managedPolicy";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { useProjectScans } from "../../onboarding/useProjectScans";
import { useEnvironmentQuery } from "../../state/query";
import { useScratchProject } from "../../hooks/useScratchProject";
import { projectEnvironment } from "../../state/projects";
import { serverEnvironment } from "../../state/server";
import {
  readEnvironmentScope,
  useEnvironmentScope,
  useEnvironmentsWithScope,
} from "../../state/session";
import { terminalEnvironment } from "../../state/terminal";
import { useThreadRunningTerminalIds } from "../../state/terminalSessions";
import { useAtomCommand } from "../../state/use-atom-command";
import { getProviderSummary } from "../settings/providerStatus";
import { AddProviderInstanceDialog } from "../settings/AddProviderInstanceDialog";
import { useDesktopCliCommand } from "../settings/CliCommandSettingsRow";
import { TerminalViewport } from "../ThreadTerminalDrawer";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import {
  AgentRowLayout,
  ReadyMark,
  RowIcon,
  SetupAgentRow,
  useWelcomeSetup,
} from "./WelcomeAgentSetup";
import { ACPRegistryIcon } from "../Icons";
import { Button, InlineButton } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { QRCodeSvg } from "../ui/qr-code";
import { ScrollArea } from "../ui/scroll-area";
import { SidebarInset } from "../ui/sidebar";
import { toastManager } from "../ui/toast";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { cn } from "../../lib/utils";
import { formatRelativeTime } from "../../timestampFormat";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

const AGENT_ONBOARDING_THREAD_ID = ThreadId.make("onboarding-agent-setup");
const SCAN_LIMIT_MESSAGE = msg(
  "Scan limit reached. Some projects or conversations may be missing.",
);

/**
 * First-run page for one computer: its agents, the projects found in agent history, and the
 * phone app. Every part is optional except one ready agent to start chatting.
 */
export function WelcomePage({
  environmentId,
  onDone,
  reviewProjects = false,
  setupInstanceId,
}: {
  readonly environmentId: EnvironmentId;
  readonly onDone: (
    projectRef?: ScopedProjectRef,
    // The agent and model the first thread opens on, as Start free picks.
    modelSelection?: ModelSelection,
  ) => void | Promise<void>;
  readonly reviewProjects?: boolean;
  // An agent to start setting up on arrival, such as from a chat banner's Set up button.
  readonly setupInstanceId?: ProviderInstanceId | undefined;
}) {
  const { environments } = useEnvironments();
  const gt = useGT();
  const label =
    environments.find((environment) => environment.environmentId === environmentId)?.label ??
    gt`this computer`;
  const { readyCount } = useWelcomeAgents(environmentId);
  const agentReady = readyCount > 0;
  // Projects and the phone wait for an agent, unless Settings opened the page to import projects.
  const projectsOpen = agentReady || reviewProjects;
  // The phone and `t3` on PATH belong to the primary computer, so only it offers them.
  const isPrimary = usePrimaryEnvironmentId() === environmentId;
  // The same access Settings → Sharing & access checks.
  const canReadRelay = useEnvironmentScope(environmentId, AuthRelayReadScope);
  const canWriteRelay = useEnvironmentScope(environmentId, AuthRelayWriteScope);
  const showPhone = welcomeOffersPhone({
    isPrimary,
    cloud: hasCloudPublicConfig(),
    canShare: canReadRelay && canWriteRelay,
    policy: useManagedPolicy(environmentId),
  });
  const [storedSelection, storeSelection] = useLocalStorage(
    welcomeImportSelectionKey(environmentId),
    null,
    StoredWelcomeImportSelection,
  );
  // Agent history is read only after the user asks: a saved selection or the Settings import shortcut.
  const [scanRequested, setScanRequested] = useState(
    () => storedSelection !== null || reviewProjects,
  );
  const scans = useProjectScans(scanRequested ? [environmentId] : []);
  // The page keeps its own copy, so a failed write (a full quota) cannot undo a choice.
  const [importSelection, setImportSelectionState] = useState(storedSelection);
  const setImportSelection = (next: WelcomeImportSelection | null) => {
    setImportSelectionState(next);
    storeSelection(next);
  };
  const [isImporting, setIsImporting] = useState(false);
  // True from Start until the landing; leaving earlier would drop the import or the landing.
  const holdPageRef = useRef(false);
  useBlocker({
    shouldBlockFn: () => {
      if (!holdPageRef.current) return false;
      toastManager.add({
        id: "welcome-finishing",
        type: "info",
        title: gt`Finishing setup`,
        description: gt`One moment.`,
      });
      return true;
    },
    // Electron cancels a quit silently when unload is blocked. A later visit resumes the import.
    enableBeforeUnload: false,
  });
  const finishingPromiseRef = useRef<Promise<boolean> | null>(null);
  // Starting before the project list loads, or while it is hidden, keeps saved picks, such as an
  // import a quit cut short.
  const keepChoicesRef = useRef(false);
  const completionErrorToastIdRef = useRef<ReturnType<typeof toastManager.add> | null>(null);
  const finish = (
    projectRef?: ScopedProjectRef,
    importWarning?: string,
    importedThreadCount = 0,
    modelSelection?: ModelSelection,
  ) => {
    if (finishingPromiseRef.current !== null) return finishingPromiseRef.current;
    if (completionErrorToastIdRef.current !== null) {
      toastManager.close(completionErrorToastIdRef.current);
      completionErrorToastIdRef.current = null;
    }

    let threadOpened = false;
    const completion = (async () => {
      if (projectRef === undefined) {
        holdPageRef.current = true;
        await completeOnboarding();
        // Release before onDone so its own navigation is not blocked.
        holdPageRef.current = false;
        await onDone();
        return;
      }
      // Setup counts as finished only once the first thread opens; onDone throws when it cannot.
      holdPageRef.current = false;
      await onDone(projectRef, modelSelection);
      threadOpened = true;
      await completeOnboarding();
    })()
      .then(() => {
        if (completionErrorToastIdRef.current !== null) {
          toastManager.close(completionErrorToastIdRef.current);
          completionErrorToastIdRef.current = null;
        }
        if (!keepChoicesRef.current) setImportSelection(null);
        if (importWarning) {
          toastManager.add({
            type: "warning",
            title: gt`Some history was not imported`,
            description: importWarning,
            timeout: 0,
          });
        } else if (importedThreadCount > 0) {
          toastManager.add({
            type: "success",
            title: gt`${plural(
              { count: importedThreadCount },
              {
                one: part`Imported ${{ count: importedThreadCount }} thread`,
                other: part`Imported ${{ count: importedThreadCount }} threads`,
              },
            )}`,
          });
        }
        return true;
      })
      .catch(() => {
        holdPageRef.current = false;
        const errorToast =
          projectRef !== undefined && !threadOpened
            ? ({ type: "error", title: gt`Could not create thread` } as const)
            : ({
                type: "error",
                title: gt`Could not finish setup`,
                description: gt`Your settings could not be saved. Try again.`,
              } as const);
        if (completionErrorToastIdRef.current === null) {
          completionErrorToastIdRef.current = toastManager.add(errorToast);
        } else {
          toastManager.update(completionErrorToastIdRef.current, errorToast);
        }
        return false;
      })
      .finally(() => {
        if (finishingPromiseRef.current === completion) {
          finishingPromiseRef.current = null;
        }
      });
    finishingPromiseRef.current = completion;
    return completion;
  };
  const projectImport = useProjectImport({
    scans,
    importSelection,
    onImportSelectionChange: setImportSelection,
    isImporting,
    setIsImporting,
    holdPageRef,
    onDone: finish,
  });
  // Without import permission, or while the projects are hidden, starting skips them.
  const selected = projectImport.canWrite && projectsOpen ? projectImport.selected : [];
  const newCount = selected.filter(projectImport.isNew).length;
  const { openScratchProject } = useScratchProject();
  // Start free lands in a thread without a project on this computer, on a free OpenCode model, and
  // imports nothing, so saved picks stay. Resolves false when it could not land there.
  const startFree = async (provider: ServerProvider, isCurrent: () => boolean) => {
    const model = freeStartModel(provider);
    if (model === null || isImporting) return false;
    keepChoicesRef.current = true;
    const project = await openScratchProject(environmentId);
    // Cancelled, or Welcome closed, while the project opened: land nowhere.
    if (project === null || !isCurrent()) return false;
    return finish(scopeProjectRef(project.environmentId, project.id), undefined, 0, {
      instanceId: provider.instanceId,
      model,
    });
  };
  const start = () => {
    keepChoicesRef.current =
      scans.some((scan) => scan.data === null) ||
      (!projectsOpen && projectImport.selected.length > 0);
    if (selected.length === 0) {
      projectImport.finishAfterImport();
      return;
    }
    // Stored now, so after a restart mid-import these stay checked even once they exist.
    projectImport.setSelectedKeys(new Set(selected.map((candidate) => candidate.key)));
    void projectImport.runImport(selected);
  };

  return (
    <SidebarInset
      {...workspaceAreaProps("home", 1, gt`Welcome`)}
      role="main"
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
        {/* The desktop window only moves where CSS opts in, so keep a titlebar strip. */}
        {isElectron ? <WorkspacePageHeader electron /> : null}
        <div className="min-h-0 flex-1 overflow-y-auto scrollbar-gutter-both">
          <div className="mx-auto flex min-h-full w-full max-w-3xl flex-col px-6 pt-12 pb-8 sm:pt-20">
            <AgentsSection
              environmentId={environmentId}
              label={label}
              isPrimary={isPrimary}
              setupInstanceId={setupInstanceId}
              onImportSourceEnabled={() => scans[0]?.refresh()}
              importing={isImporting}
              onStartFree={startFree}
            />
            {projectsOpen ? (
              <div id={`projects:${environmentId}`}>
                {scanRequested ? (
                  <ProjectsSection
                    environmentId={environmentId}
                    scan={scans[0]}
                    projectImport={projectImport}
                    isImporting={isImporting}
                    initiallyReviewing={reviewProjects}
                  />
                ) : (
                  <FindProjectsSection
                    environmentId={environmentId}
                    disabled={isImporting}
                    onFind={() => setScanRequested(true)}
                  />
                )}
              </div>
            ) : null}
            {projectsOpen && showPhone ? <PhoneSection environmentId={environmentId} /> : null}
            <div className="mt-6 flex flex-wrap items-center justify-between gap-3">
              {projectsOpen ? (
                <span />
              ) : (
                <span className="text-sm text-muted-foreground/60">
                  {gt`Projects · after your first agent is ready`}
                </span>
              )}
              <div className="flex items-center gap-3">
                {agentReady ? null : (
                  <InlineButton tone="muted" disabled={isImporting} onClick={start}>
                    <T>Start without an agent</T>
                  </InlineButton>
                )}
                <Button disabled={!agentReady || isImporting} onClick={start}>
                  {isImporting
                    ? selected.length > 0
                      ? gt`Importing…`
                      : gt`Starting…`
                    : newCount > 0
                      ? gt`${plural(
                          { count: newCount },
                          {
                            one: part`Import ${{ count: newCount }} project and start`,
                            other: part`Import ${{ count: newCount }} projects and start`,
                          },
                        )}`
                      : selected.length > 0
                        ? gt`Import threads and start`
                        : gt({ context: "verb, finishes setup" })`Start`}
                </Button>
              </div>
            </div>
            <TelemetryNotice environmentId={environmentId} />
          </div>
        </div>
      </div>
    </SidebarInset>
  );
}

/** A bright first sentence and a muted second one, as on the phone's Welcome. */
function WelcomeHeadline({
  readyCount,
  toolsMissing,
  freeOffered,
  label,
  action,
}: {
  readonly readyCount: number;
  // A tool setup needs is missing and not skipped, so the user is not done yet.
  readonly toolsMissing: boolean;
  // Start free is offered, which needs no install, sign-in, or code from the user.
  readonly freeOffered: boolean;
  // Another computer's name; the primary computer needs none.
  readonly label: string | null;
  // Sits at the end of the headline, such as Set up all.
  readonly action: ReactNode;
}) {
  const gt = useGT();
  const agentsReady = gt`${plural(
    { count: readyCount },
    {
      one: part`${{ count: readyCount }} agent ready.`,
      other: part`${{ count: readyCount }} agents ready.`,
    },
  )}`;
  const [bright, muted] =
    readyCount > 0
      ? [toolsMissing ? gt`Almost set.` : gt`You're set.`, agentsReady]
      : freeOffered
        ? [
            label === null
              ? gt`Start your first chat.`
              : gt`Start your first chat on ${{ computer: label }}.`,
            gt`Free with OpenCode, or sign in to an agent you already use.`,
          ]
        : [
            label === null
              ? gt`Set up your agents.`
              : gt`Set up your agents on ${{ computer: label }}.`,
            gt`Install, sign in, paste a code.`,
          ];
  return (
    <div className="flex flex-wrap items-center justify-between gap-3">
      <h1 className="text-2xl font-semibold tracking-tight text-foreground">
        {bright} <span className="text-muted-foreground">{muted}</span>
      </h1>
      {action}
    </div>
  );
}

function TelemetryNotice({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const messages = useMessages();
  const telemetryOff = managedTelemetryOffMessage(useManagedPolicy(environmentId), messages);
  return (
    <p className="mt-auto pt-12 text-2xs leading-relaxed text-muted-foreground/70">
      {telemetryOff === undefined ? (
        <T>
          T3 Code collects pseudonymous product usage data to improve the app. To opt out, see the{" "}
          <a
            className="underline decoration-current/40 underline-offset-2 hover:text-muted-foreground"
            href={PRIVACY_POLICY_URL}
            target="_blank"
            rel="noreferrer noopener"
          >
            privacy policy
          </a>
          .
        </T>
      ) : (
        <>
          {telemetryOff}{" "}
          <T>
            See the{" "}
            <a
              className="underline decoration-current/40 underline-offset-2 hover:text-muted-foreground"
              href={PRIVACY_POLICY_URL}
              target="_blank"
              rel="noreferrer noopener"
            >
              privacy policy
            </a>
            .
          </T>
        </>
      )}
    </p>
  );
}

// Each part of the page is one band: its label on the left, its rows on the right.
function WelcomeSection({
  title,
  children,
}: {
  readonly title: string;
  readonly children: ReactNode;
}) {
  return (
    <section className="grid gap-x-10 border-b border-border/60 py-4 sm:grid-cols-[6rem_minmax(0,1fr)]">
      <div className="flex items-center justify-between gap-2 sm:flex-col sm:items-start sm:justify-start">
        <h2 className="text-sm leading-10 text-muted-foreground">{title}</h2>
      </div>
      <div className="min-w-0">{children}</div>
    </section>
  );
}

const SkippedPrerequisites = Schema.Array(Schema.String);

/** What the computer is missing, and which of those the user skipped on this browser. */
function useHostPrerequisites(environmentId: EnvironmentId) {
  const query = useEnvironmentQuery(
    serverEnvironment.hostPrerequisites({ environmentId, input: {} }),
  );
  const [skipped, setSkipped] = useLocalStorage(
    `t3code:welcome-skipped-prerequisites:${environmentId}`,
    [],
    SkippedPrerequisites,
  );
  const all = query.data?.missing ?? [];
  const missing = all.filter((item) => !skipped.includes(item.kind));
  return {
    all,
    missing,
    skippedCount: all.length - missing.length,
    skip: (kind: HostPrerequisite["kind"]) => setSkipped([...skipped, kind]),
    showSkipped: () => setSkipped([]),
    refresh: query.refresh,
  };
}

/**
 * Tools the computer is missing, each with a fix that runs here when it needs no administrator
 * password. Checks again when a fix's command ends and when the window regains focus, since the
 * macOS and Windows installers finish in their own windows. Every row can be skipped and shown again.
 */
function PrerequisitesSection({
  environmentId,
  prerequisites,
}: {
  readonly environmentId: EnvironmentId;
  readonly prerequisites: ReturnType<typeof useHostPrerequisites>;
}) {
  const gt = useGT();
  const serverConfig = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const canOperateTerminal = useEnvironmentScope(environmentId, AuthTerminalOperateScope);
  const [fixing, setFixing] = useState<HostPrerequisite | null>(null);
  // One fix runs at a time: opening another terminal would stop the running one.
  const [fixEnded, setFixEnded] = useState(false);
  const recheck = useEffectEvent(prerequisites.refresh);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- an installer that runs in its own window ends unseen, so returning to this window checks again
  useEffect(() => {
    const onFocus = () => recheck();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, []);
  const { missing, skippedCount } = prerequisites;
  if (missing.length === 0 && fixing === null && skippedCount === 0) return null;
  const reason = (kind: HostPrerequisite["kind"]) => {
    switch (kind) {
      case "developerTools":
        return gt`Apple's developer tools include Git, which projects need. Installing opens Apple's installer.`;
      case "git":
        return gt`Projects need Git. Threads without a project work without it.`;
      case "gitBash":
        return gt`Claude Code on Windows runs its commands in Git Bash, which comes with Git for Windows.`;
      case "curl":
        return gt`Agent installers download with curl.`;
    }
  };
  return (
    <WelcomeSection
      title={gt({ context: "section heading, tools to install before setup" })`Tools`}
    >
      {missing.map((item) => (
        <PrerequisiteRow
          key={item.kind}
          name={HOST_PREREQUISITE_NAMES[item.kind]}
          detail={reason(item.kind)}
          fix={item.fix}
          canRun={canOperateTerminal && serverConfig !== null}
          running={fixing?.kind === item.kind}
          blocked={fixing !== null && !fixEnded}
          onRun={() => {
            setFixing(item);
            setFixEnded(false);
          }}
          onSkip={() => prerequisites.skip(item.kind)}
        />
      ))}
      {skippedCount > 0 ? (
        <div className="flex min-h-10 items-center pl-8 text-xs">
          <InlineButton tone="muted" onClick={prerequisites.showSkipped}>
            {gt`${plural(
              { count: skippedCount },
              {
                one: part`Show ${{ count: skippedCount }} skipped tool`,
                other: part`Show ${{ count: skippedCount }} skipped tools`,
              },
            )}`}
          </InlineButton>
        </div>
      ) : null}
      {fixing !== null && fixing.fix.type === "command" && serverConfig !== null ? (
        <AgentInstallTerminal
          key={fixing.kind}
          session={{
            environmentId,
            agent: HOST_PREREQUISITE_NAMES[fixing.kind],
            cwd: serverConfig.cwd,
            command: fixing.fix.command,
            keybindings: serverConfig.keybindings,
            run: true,
          }}
          onCommandFinished={() => {
            setFixEnded(true);
            recheck();
          }}
          onClose={() => {
            setFixing(null);
            recheck();
          }}
        />
      ) : null}
    </WelcomeSection>
  );
}

function PrerequisiteRow({
  name,
  detail,
  fix,
  canRun,
  running,
  blocked,
  onRun,
  onSkip,
}: {
  readonly name: string;
  readonly detail: string;
  readonly fix: HostPrerequisite["fix"];
  // Whether this connection can run the fix in a terminal on the computer.
  readonly canRun: boolean;
  readonly running: boolean;
  // Another tool's fix is running.
  readonly blocked: boolean;
  readonly onRun: () => void;
  readonly onSkip: () => void;
}) {
  const gt = useGT();
  const { copyToClipboard, isCopied } = useCopyToClipboard({ timeout: 1500 });
  const runnable = fix.type === "command" && !fix.needsAdmin && canRun;
  return (
    <div className="flex min-h-10 flex-wrap items-center gap-x-3 gap-y-2 py-1">
      <RowIcon>
        <WrenchIcon className="size-4" />
      </RowIcon>
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-medium text-foreground">
          <T>
            Before you start, install <Var>{name}</Var>
          </T>
        </span>
        <span className="block text-xs text-muted-foreground">{detail}</span>
        {fix.type === "command" && !runnable ? (
          <code className="mt-1 block font-mono text-xs text-foreground select-all">
            {fix.command}
          </code>
        ) : null}
      </span>
      <div className="flex items-center gap-1">
        <Button size="xs" variant="ghost-muted" onClick={onSkip}>
          <T context="verb, skips installing a tool">Skip</T>
        </Button>
        {fix.type === "download" ? (
          <Button
            size="xs"
            variant="outline"
            render={<a href={fix.url} target="_blank" rel="noreferrer noopener" />}
          >
            <T>Download</T>
          </Button>
        ) : runnable ? (
          <Button size="xs" variant="outline" disabled={running || blocked} onClick={onRun}>
            {running ? gt`Installing…` : gt`Install`}
          </Button>
        ) : (
          <Button
            size="xs"
            variant="outline"
            onClick={() => copyToClipboard(fix.command, undefined)}
          >
            {isCopied ? <CheckIcon /> : <CopyIcon />}
            <T>Copy command</T>
          </Button>
        )}
      </div>
    </div>
  );
}

interface AgentTerminalSession {
  readonly environmentId: EnvironmentId;
  readonly providerInstanceId: ServerProvider["instanceId"];
  readonly agent: string;
  readonly cwd: string;
  readonly command: string;
  readonly keybindings: ServerConfig["keybindings"];
}

/**
 * What the setup terminal types for an agent: the vendor's install script, or the CLI's sign-in
 * once installed. Null when the agent has no such command.
 */
function terminalCommandFor(provider: ServerProvider, serverConfig: ServerConfig | null) {
  if (serverConfig === null) return null;
  const os = serverConfig.environment.platform.os;
  if (provider.installed) {
    return resolveOnboardingProviderLoginCommand(provider, serverConfig.settings, os);
  }
  return resolveOnboardingProviderInstallCommand(provider.driver, os);
}

// Shared by the page (to enable Start) and the agents section, so both agree on what is ready.
function useWelcomeAgents(environmentId: EnvironmentId) {
  const providers = useAtomValue(serverEnvironment.providersValueAtom(environmentId));
  const serverConfig = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const managedPolicy = serverConfig?.managedPolicy;
  return {
    providers,
    serverConfig,
    ...groupWelcomeAgents(providers, serverConfig?.settings, agentName, (provider) =>
      isManagedDriverAllowed(managedPolicy, provider.driver),
    ),
  };
}

const isImportSource = Schema.is(AgentSessionSource);

const ACP_REGISTRY_DRIVER_KIND = ProviderDriverKind.make("acpRegistry");
const OPENCODE_DRIVER_KIND = ProviderDriverKind.make("opencode");
// OpenCode's server usually reports ready seconds after install; past this, Start free offers a retry.
const FREE_START_READY_TIMEOUT_MS = 120_000;

/** The headline, with Set up all, and the agents: one first-class agent open at a time. */
function AgentsSection({
  environmentId,
  label,
  isPrimary,
  setupInstanceId,
  onImportSourceEnabled,
  importing,
  onStartFree,
}: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly isPrimary: boolean;
  readonly setupInstanceId: ProviderInstanceId | undefined;
  // The project scan only reads agents that are on, so turning one on can find more history.
  readonly onImportSourceEnabled: () => void;
  // An import is running; Start free would leave the page before it ends.
  readonly importing: boolean;
  // Opens the first thread once Start free's agent is ready; false when that failed. `isCurrent`
  // turns false once that start is cancelled or Welcome closes.
  readonly onStartFree: (provider: ServerProvider, isCurrent: () => boolean) => Promise<boolean>;
}) {
  const { serverConfig, checking, readyCount, firstClass, found, available } =
    useWelcomeAgents(environmentId);
  const gt = useGT();
  const m = useMessages();
  const managedPolicy = useManagedPolicy(environmentId);
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });
  const persistProviderInstance = usePersistEnvironmentProviderInstanceMutation(environmentId);
  const canOperateTerminal = useEnvironmentScope(environmentId, AuthTerminalOperateScope);
  const canManageProviders = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const [terminalSession, setTerminalSession] = useState<AgentTerminalSession | null>(null);
  const [moreOpen, setMoreOpen] = useState<boolean | null>(null);
  const [addingProvider, setAddingProvider] = useState(false);
  const [optionalSignInIds, setOptionalSignInIds] = useState<ReadonlySet<ProviderInstanceId>>(
    () => new Set(),
  );
  const [freeStart, dispatchFreeStart] = useReducer(freeStartTransition, FREE_START_IDLE);
  // The Start free attempt that may still open a thread; null once it is cancelled or Welcome closes.
  const liveFreeStartRef = useRef<number | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drops a pending Start free when Welcome unmounts, so it cannot finish setup from another page
  useEffect(
    () => () => {
      liveFreeStartRef.current = null;
    },
    [],
  );
  const prerequisites = useHostPrerequisites(environmentId);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- asks the environment to refresh its provider list when the environment changes
  useEffect(() => {
    void refreshProviders({ environmentId, input: {} });
  }, [environmentId, refreshProviders]);

  // Opened once the finished checks find nothing, since adding an agent is then the task. A first
  // status can be wrong, so this waits for the checks, and a later check never closes it.
  if (moreOpen === null && !checking && found.length === 0 && firstClass.length === 0) {
    setMoreOpen(true);
  }
  const showMore = moreOpen ?? false;
  const acpAllowed = isManagedDriverAllowed(serverConfig?.managedPolicy, ACP_REGISTRY_DRIVER_KIND);
  const settings = serverConfig?.settings;
  const stateOf = (provider: ServerProvider) => welcomeAgentState(provider, settings);
  const isOpenCodeFreeReady = (provider: ServerProvider) =>
    provider.driver === "opencode" &&
    stateOf(provider) === "ready" &&
    provider.auth.type === "opencode-free";
  const keepOptionalSignIn = (id: ProviderInstanceId) => {
    const provider = firstClass.find((entry) => entry.instanceId === id);
    if (!provider || provider.driver !== "opencode") return false;
    const state = stateOf(provider);
    if (state === "ready" && provider.auth.type !== "opencode-free") return false;
    return state === "checking" || isOpenCodeFreeReady(provider);
  };
  if (optionalSignInIds.size > 0 && [...optionalSignInIds].some((id) => !keepOptionalSignIn(id))) {
    setOptionalSignInIds(new Set([...optionalSignInIds].filter(keepOptionalSignIn)));
  }
  const setupModeLocked = (provider: ServerProvider) =>
    managedInstanceLocks(managedPolicy, provider.driver, m)?.configKeys.has("setupMode") ?? false;
  const stepOf = (provider: ServerProvider) => {
    const step = welcomeSetupStep(provider, settings, setupModeLocked(provider));
    // With no sign-in command to type, such as Antigravity on an older server, Settings signs in.
    return step === "terminalSignIn" &&
      serverConfig !== null &&
      terminalCommandFor(provider, serverConfig) === null
      ? "done"
      : step;
  };
  // Free-ready OpenCode can still open the optional Zen & Go sign-in step on demand,
  // and keeps that step open across transient "checking" refreshes.
  const phaseOf = (provider: ServerProvider): WelcomeSetupStep => {
    if (optionalSignInIds.has(provider.instanceId)) {
      if (stateOf(provider) === "checking") return "signIn";
      if (isOpenCodeFreeReady(provider)) {
        return provider.setup?.canAuthenticate ? "signIn" : "done";
      }
    }
    return stepOf(provider);
  };
  // Other rows keep their instance's mode; only a first-class row's Set up changes it.
  const terminalStepOf = (provider: ServerProvider) => {
    const step = welcomeSetupStep(provider, settings, true);
    return (step === "terminalInstall" || step === "terminalSignIn") &&
      terminalCommandFor(provider, serverConfig) !== null
      ? step
      : null;
  };
  // Set up reads the computer's latest config, since it can run long after a render.
  const readConfig = () => appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId));

  const openTerminal = (provider: ServerProvider) => {
    const config = readConfig();
    const command = terminalCommandFor(provider, config);
    if (
      command === null ||
      config === null ||
      !readEnvironmentScope(environmentId, AuthTerminalOperateScope)
    ) {
      return;
    }
    setTerminalSession({
      environmentId,
      providerInstanceId: provider.instanceId,
      agent: agentName(provider),
      cwd: config.cwd,
      command,
      keybindings: config.keybindings,
    });
  };

  // Turn on only enables the agent; Set up also moves a ChatGPT account instance to the CLI.
  const turnOn = async (provider: ServerProvider, setUp: boolean) => {
    const config = readConfig();
    if (config === null) return false;
    const instance = config.settings.providerInstances[provider.instanceId] ?? {
      driver: provider.driver,
    };
    const result = await persistProviderInstance({
      operation: "upsert",
      instanceId: provider.instanceId,
      instance: setUp
        ? setUpInstance(instance, setupModeLocked(provider))
        : turnedOnInstance(instance),
    });
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        const cause = squashAtomCommandFailure(result);
        toastManager.add({
          type: "error",
          title: gt`Could not turn on ${{ agent: agentName(provider) }}`,
          ...(cause instanceof Error ? { description: cause.message } : {}),
        });
      }
      return false;
    }
    void refreshProviders({ environmentId, input: { instanceId: provider.instanceId } });
    if (isImportSource(provider.driver)) onImportSourceEnabled();
    return true;
  };

  // Closes the setup terminal only when it belongs to this agent.
  const closeTerminalFor = (instanceId: ProviderInstanceId) => {
    if (terminalSession?.providerInstanceId !== instanceId) return;
    setTerminalSession(null);
    void refreshProviders({ environmentId, input: {} });
  };

  const setup = useWelcomeSetup({
    environmentId,
    setupModeLocked,
    turnOn: (provider) => turnOn(provider, true),
    finished: (instanceId) =>
      firstClass.some(
        (provider) => provider.instanceId === instanceId && phaseOf(provider) === "done",
      ),
    onCancel: (instanceId) => {
      if (freeStart.phase !== "idle" && freeStart.instanceId === instanceId) {
        liveFreeStartRef.current = null;
        dispatchFreeStart({ type: "cancel" });
      }
      if (optionalSignInIds.has(instanceId)) {
        setOptionalSignInIds((current) => {
          const next = new Set(current);
          next.delete(instanceId);
          return next;
        });
      }
      closeTerminalFor(instanceId);
    },
  });
  const canSetUp = canManageProviders && serverConfig !== null;
  // Installs that would fail for a tool the computer lacks wait for it, even if it was skipped.
  const blockedBy = (provider: ServerProvider) => {
    const kind = installBlockedBy(provider, prerequisites.all);
    return kind === null ? null : HOST_PREREQUISITE_NAMES[kind];
  };
  const toSetUp = firstClass.filter(
    (provider) => stepOf(provider) !== "done" && blockedBy(provider) === null,
  );
  const needsWork = (instanceId: ProviderInstanceId) =>
    firstClass.some(
      (provider) => provider.instanceId === instanceId && phaseOf(provider) !== "done",
    );
  const openId = openSetupAgent(setup.queue, needsWork);
  const startOptionalSignIn = (instanceId: ProviderInstanceId) => {
    setOptionalSignInIds((current) => {
      const next = new Set(current);
      next.add(instanceId);
      return next;
    });
    void setup.start([instanceId]);
  };

  // Offered while no agent is ready; sign-in stays below it as the other way in. Once pressed, the
  // row stays until the first thread opens, whatever the agent's status does meanwhile.
  const freeProvider =
    freeStart.phase !== "idle"
      ? (firstClass.find((provider) => provider.instanceId === freeStart.instanceId) ?? null)
      : readyCount === 0
        ? freeStartProvider(firstClass)
        : null;
  const freeShown = freeStart.phase !== "idle" || freeProvider !== null;
  // OpenCode ready with no free model, such as none offered or a connected paid account: the
  // normal setup stays, with a note.
  const freeEmpty =
    freeStart.phase !== "idle" && freeProvider !== null && freeModelsUnavailable(freeProvider);
  const freeReady =
    freeStart.phase === "starting" &&
    freeProvider !== null &&
    isProviderReadyForPrompt(freeProvider) &&
    freeStartModel(freeProvider) !== null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opens the first thread once the server reports Start free's agent ready, which can be minutes after the click
  useEffect(() => {
    const { attempt } = freeStart;
    if (freeStart.phase === "starting" && freeEmpty) {
      dispatchFreeStart({ type: "failed", attempt });
      return;
    }
    if (!freeReady || freeProvider === null) return;
    dispatchFreeStart({ type: "ready", attempt });
    void onStartFree(freeProvider, () => liveFreeStartRef.current === attempt).then((opened) => {
      if (!opened) dispatchFreeStart({ type: "failed", attempt });
    });
  }, [freeEmpty, freeProvider, freeReady, freeStart, onStartFree]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- bounds the wait for the server to report OpenCode ready, so Start free ends in a retry instead of waiting forever
  useEffect(() => {
    if (freeStart.phase !== "starting") return;
    const { attempt } = freeStart;
    const timer = window.setTimeout(
      () => dispatchFreeStart({ type: "failed", attempt }),
      FREE_START_READY_TIMEOUT_MS,
    );
    return () => window.clearTimeout(timer);
  }, [freeStart]);
  const startFree = async (provider: ServerProvider) => {
    const attempt = freeStart.attempt + 1;
    // A press while a start runs is ignored, as the transition ignores it.
    if (freeStart.phase === "idle" || freeStart.phase === "failed") {
      liveFreeStartRef.current = attempt;
    }
    dispatchFreeStart({ type: "start", instanceId: provider.instanceId });
    const [installed] = await setup.start([provider.instanceId]);
    dispatchFreeStart({ type: installed ? "installed" : "failed", attempt });
  };

  // A chat banner's Set up opens this page to set up its agent; that waits for the agent's status.
  const bannerSetupStartedRef = useRef(false);
  const bannerAgentListed = firstClass.some((provider) => provider.instanceId === setupInstanceId);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- starts the Set up a chat banner asked for once the agent's status has loaded
  useEffect(() => {
    if (bannerSetupStartedRef.current || setupInstanceId === undefined) return;
    if (!canSetUp || !bannerAgentListed) return;
    bannerSetupStartedRef.current = true;
    void setup.start([setupInstanceId]);
  }, [bannerAgentListed, canSetUp, setup, setupInstanceId]);

  const settingsAction = (provider: ServerProvider, actionLabel: string) => (
    <Button
      size="xs"
      variant="outline"
      aria-label={gt`${{ action: actionLabel }}: ${{ agent: agentName(provider) }}`}
      render={
        <Link
          to="/settings/providers"
          search={{ environmentId, instanceId: provider.instanceId }}
        />
      }
    >
      {actionLabel}
    </Button>
  );

  // One action per agent, the same in the list and in the grid.
  const actionFor = (provider: ServerProvider) => {
    const state = stateOf(provider);
    const name = agentName(provider);
    if (state === "disabled") {
      return (
        <Button
          size="xs"
          variant="outline"
          aria-label={gt`Turn on: ${{ agent: name }}`}
          disabled={!canManageProviders || serverConfig === null}
          onClick={() => void turnOn(provider, false)}
        >
          <T>Turn on</T>
        </Button>
      );
    }
    // Settings updates a broken CLI the way it was installed, including a custom binary path.
    if (isBrokenVersion(provider))
      return settingsAction(provider, gt({ context: "verb, updates an agent CLI" })`Update`);
    const terminalStep = terminalStepOf(provider);
    if (terminalStep !== null) {
      return (
        <TerminalAction
          name={name}
          signIn={terminalStep === "terminalSignIn"}
          disabled={
            terminalSession?.providerInstanceId === provider.instanceId ||
            serverConfig === null ||
            !canOperateTerminal
          }
          onClick={() => openTerminal(provider)}
        />
      );
    }
    return settingsAction(
      provider,
      state === "signIn" ? gt`Sign in` : state === "attention" ? gt`Details` : gt`Set up`,
    );
  };

  const everyAgent = [...firstClass, ...found, ...available];
  // With rows above it, the fold only adds agents; alone, it is where setup starts.
  const listsAgents = firstClass.length > 0 || found.length > 0;
  const notes = [
    !canOperateTerminal && everyAgent.some((provider) => terminalStepOf(provider) !== null)
      ? gt`This connection cannot control terminals.`
      : null,
    !canManageProviders &&
    (acpAllowed ||
      toSetUp.length > 0 ||
      everyAgent.some((provider) => stateOf(provider) === "disabled"))
      ? gt`This connection cannot manage agents.`
      : null,
  ].filter((note) => note !== null);

  return (
    <>
      <WelcomeHeadline
        readyCount={readyCount}
        toolsMissing={prerequisites.missing.length > 0}
        freeOffered={freeShown}
        label={isPrimary ? null : label}
        action={
          toSetUp.length > 1 ? (
            <Button
              size="sm"
              variant="outline"
              disabled={
                !canSetUp || toSetUp.every((provider) => setup.queue.includes(provider.instanceId))
              }
              onClick={() => void setup.start(toSetUp.map((provider) => provider.instanceId))}
            >
              <T>Set up all</T>
            </Button>
          ) : null
        }
      />
      <div className="mt-10 border-t border-border/60">
        <PrerequisitesSection environmentId={environmentId} prerequisites={prerequisites} />
        <WelcomeSection title={gt`Agents`}>
          {freeShown ? (
            <StartFreeRow
              state={freeStart}
              empty={freeEmpty}
              disabled={!canSetUp || freeProvider === null || importing}
              onStart={() => {
                if (freeProvider !== null) void startFree(freeProvider);
              }}
            />
          ) : null}
          {firstClass.map((provider) => (
            <SetupAgentRow
              key={provider.instanceId}
              environmentId={environmentId}
              provider={provider}
              settings={settings}
              phase={phaseOf(provider)}
              open={openId === provider.instanceId}
              waiting={
                openId !== provider.instanceId &&
                setup.queue.includes(provider.instanceId) &&
                needsWork(provider.instanceId)
              }
              primary={!freeShown && toSetUp[0] === provider && openId === null}
              canSetUp={canSetUp}
              freeOffered={freeShown}
              installBlockedBy={blockedBy(provider)}
              terminalAvailable={
                canOperateTerminal && terminalCommandFor(provider, serverConfig) !== null
              }
              platform={serverConfig?.environment.platform.os ?? "unknown"}
              setup={setup}
              onOptionalSignIn={
                isOpenCodeFreeReady(provider) && provider.setup?.canAuthenticate
                  ? () => startOptionalSignIn(provider.instanceId)
                  : undefined
              }
              onOpenTerminal={() => openTerminal(provider)}
              settingsLink={(actionLabel) => settingsAction(provider, actionLabel)}
            />
          ))}
          {found.map((provider) => (
            <AgentRow
              key={provider.instanceId}
              provider={provider}
              state={stateOf(provider)}
              action={actionFor(provider)}
            />
          ))}
          {checking && firstClass.length === 0 && found.length === 0 ? (
            <p className="text-sm leading-10 text-muted-foreground">
              <T>
                Checking <Var>{label}</Var>…
              </T>
            </p>
          ) : null}
          {notes.map((note) => (
            <p key={note} className="pl-8 text-xs text-muted-foreground">
              {note}
            </p>
          ))}
          <Collapsible open={showMore} onOpenChange={setMoreOpen}>
            <CollapsibleTrigger className="group flex min-h-10 w-full items-center gap-3 rounded-md text-left outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset">
              <RowIcon>
                <PlusIcon className="size-4" />
              </RowIcon>
              <span
                className={cn(
                  "text-sm group-hover:text-foreground",
                  listsAgents ? "text-muted-foreground" : "text-foreground",
                )}
              >
                {listsAgents ? gt`Add more agents` : gt`Set up an agent`}
              </span>
              {showMore ? null : <AgentLogoStack providers={available} acp={acpAllowed} />}
              <ChevronDownIcon className="ml-auto size-4 text-muted-foreground group-data-panel-open:rotate-180" />
            </CollapsibleTrigger>
            <CollapsiblePanel>
              <div className="grid grid-cols-1 gap-x-8 sm:grid-cols-2">
                {available.map((provider) => (
                  <AgentRow
                    key={provider.instanceId}
                    provider={provider}
                    state={stateOf(provider)}
                    compact
                    action={actionFor(provider)}
                  />
                ))}
              </div>
              {acpAllowed ? (
                <div className="flex min-h-9 items-center gap-3">
                  <RowIcon>
                    <ACPRegistryIcon className="size-4" />
                  </RowIcon>
                  <span className="min-w-0 flex-1 text-sm text-muted-foreground">
                    <T>More agents in the ACP Registry</T>
                  </span>
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={!canManageProviders}
                    onClick={() => setAddingProvider(true)}
                  >
                    <T>Browse</T>
                  </Button>
                </div>
              ) : null}
            </CollapsiblePanel>
          </Collapsible>
          {isPrimary ? <CliPathSetup /> : null}
          {terminalSession !== null ? (
            <AgentInstallTerminal
              key={`${terminalSession.environmentId}:${terminalSession.providerInstanceId}:${terminalSession.command}`}
              session={terminalSession}
              onCommandFinished={() =>
                void refreshProviders({
                  environmentId,
                  input: { instanceId: terminalSession.providerInstanceId },
                })
              }
              onClose={() => closeTerminalFor(terminalSession.providerInstanceId)}
            />
          ) : null}
          {addingProvider ? (
            <AddProviderInstanceDialog
              open
              environmentId={environmentId}
              environmentLabel={label}
              showMoreProviders
              onOpenChange={setAddingProvider}
              offerChatGptAccount={false}
              onCreated={(_instanceId, driver) => {
                void refreshProviders({ environmentId, input: {} });
                // A new Claude Code, Codex, or Pi instance can bring more history to import.
                if (isImportSource(driver)) onImportSourceEnabled();
              }}
            />
          ) : null}
        </WelcomeSection>
      </div>
    </>
  );
}

/** The no-account way in: OpenCode's free models, with signing in to an agent below as the other way. */
function StartFreeRow({
  state,
  empty,
  disabled,
  onStart,
}: {
  readonly state: FreeStartState;
  // OpenCode is ready but its server lists no free models right now.
  readonly empty: boolean;
  readonly disabled: boolean;
  readonly onStart: () => void;
}) {
  const busy =
    state.phase === "installing" || state.phase === "starting" || state.phase === "opening";
  return (
    <div className="flex min-h-10 flex-wrap items-center gap-x-3 gap-y-2 border-b border-border/60 pt-1 pb-3">
      <RowIcon>
        <ProviderInstanceIcon
          driverKind={OPENCODE_DRIVER_KIND}
          displayName="OpenCode"
          iconClassName="size-[18px]"
        />
      </RowIcon>
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-medium text-foreground">
          <T>No subscription? Start free</T>
        </span>
        <span className="block text-xs text-muted-foreground">
          {empty ? (
            <T>OpenCode has no free models right now. Sign in to an agent below instead.</T>
          ) : state.phase === "failed" ? (
            <T>Could not start OpenCode. Try again, or sign in to an agent below.</T>
          ) : (
            <T>
              Installs OpenCode and opens a thread on its free models, which OpenCode provides with
              rate limits. No account needed. Or sign in to an agent below.
            </T>
          )}
        </span>
      </span>
      <Button size="sm" disabled={disabled || busy || empty} onClick={onStart}>
        {state.phase === "installing" ? (
          <T>Installing…</T>
        ) : busy ? (
          <T>Starting…</T>
        ) : state.phase === "failed" ? (
          <T>Try again</T>
        ) : (
          <T>Start free</T>
        )}
      </Button>
    </div>
  );
}

// A quiet preview of what the fold holds; the names are inside it.
function AgentLogoStack({
  providers,
  acp,
}: {
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly acp: boolean;
}) {
  if (providers.length === 0 && !acp) return null;
  return (
    <span className="flex items-center gap-2 opacity-60 grayscale" aria-hidden>
      {providers.slice(0, 6).map((provider) => (
        <ProviderInstanceIcon
          key={provider.instanceId}
          driverKind={provider.driver}
          displayName={agentName(provider)}
          iconClassName="size-3.5"
        />
      ))}
      {acp ? <ACPRegistryIcon className="size-3.5" /> : null}
    </span>
  );
}

/** Asks before reading agent history: one click finds projects and can also allow usage stats. */
function FindProjectsSection({
  environmentId,
  disabled,
  onFind,
}: {
  readonly environmentId: EnvironmentId;
  readonly disabled: boolean;
  readonly onFind: () => void;
}) {
  const gt = useGT();
  const { label: importSourcesLabel, count: importSourceCount } =
    useImportSourcesLabel(environmentId);
  const { providers, serverConfig } = useWelcomeAgents(environmentId);
  const persistProviderInstance = usePersistEnvironmentProviderInstanceMutation(environmentId);
  const [includeUsage, setIncludeUsage] = useState(true);
  const usageCheckboxId = `welcome-usage-access-${environmentId}`;
  const find = async () => {
    onFind();
    if (!includeUsage || !serverConfig) return;
    const results = await Promise.all(
      (providers ?? []).flatMap((provider) => {
        if (!provider.enabled || !isImportSource(provider.driver)) return [];
        const instance = serverConfig.settings.providerInstances[provider.instanceId];
        if (instance?.usageAccess !== undefined) return [];
        return [
          persistProviderInstance({
            operation: "upsert",
            instanceId: provider.instanceId,
            instance: withProviderUsageAccess(instance, provider.driver, "allowed"),
          }),
        ];
      }),
    );
    // Discovery goes ahead either way; Usage asks again for any agent that did not save.
    if (results.some((result) => result._tag === "Failure" && !isAtomCommandInterrupted(result))) {
      toastManager.add({ type: "error", title: gt`Could not save usage access` });
    }
  };
  if (importSourceCount === 0) return null;
  return (
    <WelcomeSection title={gt`Projects`}>
      <div className="flex min-h-10 flex-wrap items-center gap-x-3 gap-y-2 py-1">
        <RowIcon>
          <FolderSearchIcon className="size-4" />
        </RowIcon>
        <span className="min-w-0 flex-1">
          <span className="block text-sm font-medium text-foreground">
            <T>Bring in your projects</T>
          </span>
          <span className="block text-xs text-muted-foreground">
            <T>
              T3 Code can read your <Var>{importSourcesLabel}</Var> session history to find the
              folders you worked in, and their git remotes.
            </T>
          </span>
        </span>
        <Button size="sm" variant="outline" disabled={disabled} onClick={() => void find()}>
          <T>Find my projects</T>
        </Button>
      </div>
      <label htmlFor={usageCheckboxId} className="flex items-center gap-3 py-1 ps-8 text-xs">
        <RowIcon>
          <Checkbox
            id={usageCheckboxId}
            checked={includeUsage}
            disabled={disabled}
            onCheckedChange={(checked) => setIncludeUsage(Boolean(checked))}
          />
        </RowIcon>
        <span className="text-muted-foreground">
          <T>
            Also show my usage stats from these agents, which can read their sign-in to check limits
          </T>
        </span>
      </label>
    </WelcomeSection>
  );
}

function ProjectsSection({
  environmentId,
  scan,
  projectImport,
  isImporting,
  initiallyReviewing,
}: {
  readonly environmentId: EnvironmentId;
  readonly scan: ReturnType<typeof useProjectScans>[number] | undefined;
  readonly projectImport: ReturnType<typeof useProjectImport>;
  readonly isImporting: boolean;
  readonly initiallyReviewing: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const { label: importSourcesLabel } = useImportSourcesLabel(environmentId);
  const [reviewing, setReviewing] = useState(initiallyReviewing);
  const {
    canWrite,
    candidates,
    isNew,
    recent,
    selected,
    selectedKeys,
    setSelectedKeys,
    visibleImportError,
  } = projectImport;
  if (scan === undefined) return null;
  if (scan.isPending && candidates.length === 0) {
    return (
      <WelcomeSection title={gt`Projects`}>
        <p className="text-sm leading-10 text-muted-foreground">
          <T>
            Looking for projects in your <Var>{importSourcesLabel}</Var> history…
          </T>
        </p>
      </WelcomeSection>
    );
  }
  const retry = (
    <Button variant="ghost" size="sm" onClick={scan.refresh}>
      <T>Retry</T>
    </Button>
  );
  if (scan.error !== null && candidates.length === 0) {
    return (
      <WelcomeSection title={gt`Projects`}>
        <div
          role="alert"
          className="flex min-h-10 items-center justify-between gap-3 text-sm text-muted-foreground"
        >
          <span>{gt`Could not check projects. ${{ error: scan.error }}`}</span>
          {retry}
        </div>
      </WelcomeSection>
    );
  }
  if (candidates.length === 0) {
    return scan.data?.truncated ? (
      <WelcomeSection title={gt`Projects`}>
        <p className="text-xs leading-10 text-muted-foreground" role="status">
          {m(SCAN_LIMIT_MESSAGE)}
        </p>
      </WelcomeSection>
    ) : null;
  }

  const allKeys = candidates.map((candidate) => candidate.key);
  // Checking the box picks recent new projects, else any new ones, else everything listed.
  const fresh = candidates.filter(isNew);
  const defaultKeys = (recent.length > 0 ? recent : fresh.length > 0 ? fresh : candidates).map(
    (candidate) => candidate.key,
  );
  const partial =
    selected.length > 0 &&
    selected.length < candidates.length &&
    !(selected.length === defaultKeys.length && defaultKeys.every((key) => selectedKeys.has(key)));
  return (
    <WelcomeSection title={gt`Projects`}>
      <div className="flex min-h-10 items-center gap-3 py-1">
        <label className="flex min-w-0 flex-1 items-center gap-3">
          <RowIcon>
            <Checkbox
              checked={canWrite && selected.length > 0}
              indeterminate={canWrite && partial}
              disabled={isImporting || !canWrite}
              onCheckedChange={(checked) =>
                setSelectedKeys(new Set(checked ? defaultKeys : []), { optedOut: !checked })
              }
            />
          </RowIcon>
          <span className="min-w-0 flex-1">
            <span className="block text-sm font-medium text-foreground">
              {canWrite && selected.length > 0
                ? gt`${plural(
                    { count: selected.length },
                    {
                      one: part`Import ${{ count: selected.length }} project and its threads`,
                      other: part`Import ${{ count: selected.length }} projects and their threads`,
                    },
                  )}`
                : gt`Import projects and their threads`}
            </span>
            <span className="block text-xs text-muted-foreground">
              <T>
                From your <Var>{importSourcesLabel}</Var> history
              </T>
            </span>
          </span>
        </label>
        {canWrite ? (
          <Button
            variant="ghost-muted"
            size="xs"
            aria-expanded={reviewing}
            onClick={() => setReviewing((open) => !open)}
          >
            {reviewing
              ? gt`Hide`
              : gt`${plural(
                  { count: candidates.length },
                  {
                    one: part`Review all ${{ count: candidates.length }}`,
                    other: part`Review all ${{ count: candidates.length }}`,
                  },
                )}`}
            <ChevronDownIcon className={cn("size-3.5", reviewing && "rotate-180")} />
          </Button>
        ) : null}
      </div>
      {reviewing && canWrite ? (
        // The negative margin lines the list's checkboxes up with the one above it.
        <fieldset className="-mx-1.5 mt-1 min-w-0" disabled={isImporting}>
          <div className="flex items-center justify-between gap-3 px-2 text-xs text-muted-foreground">
            <span role="status">
              {gt`${plural(
                { selected: selected.length },
                {
                  one: part`${{ selected: selected.length }} of ${{ total: candidates.length }} selected`,
                  other: part`${{ selected: selected.length }} of ${{ total: candidates.length }} selected`,
                },
              )}`}
            </span>
            <div className="flex items-center gap-1">
              <Button
                variant="ghost"
                size="xs"
                disabled={selected.length === candidates.length}
                onClick={() => setSelectedKeys(new Set(allKeys))}
              >
                <T>Select all</T>
              </Button>
              <Button
                variant="ghost"
                size="xs"
                disabled={selected.length === 0}
                onClick={() => setSelectedKeys(new Set(), { optedOut: true })}
              >
                <T>Select none</T>
              </Button>
            </div>
          </div>
          <ScrollArea scrollFade className="mt-1 h-auto max-h-80">
            <div className="space-y-0.5 pr-3">
              <ImportCandidateList
                candidates={candidates}
                selectedKeys={selectedKeys}
                onSelectionChange={setSelectedKeys}
              />
            </div>
          </ScrollArea>
        </fieldset>
      ) : null}
      {scan.data?.truncated ? (
        <p className="pl-8 text-xs text-muted-foreground" role="status">
          {m(SCAN_LIMIT_MESSAGE)}
        </p>
      ) : null}
      {scan.error !== null ? (
        <div
          role="alert"
          className="flex items-center justify-between gap-3 pl-8 text-sm text-muted-foreground"
        >
          <span>{gt`Could not check projects again. ${{ error: scan.error }}`}</span>
          {retry}
        </div>
      ) : null}
      {visibleImportError ? (
        <p className="pt-1 pl-8 text-sm text-destructive">{m(visibleImportError)}</p>
      ) : null}
    </WelcomeSection>
  );
}

function PhoneSection({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  return (
    <WelcomeSection title={gt`Phone`}>
      <Collapsible open={open} onOpenChange={setOpen}>
        <div className="flex min-h-10 items-center gap-3 py-1">
          <RowIcon>
            <SmartphoneIcon className="size-4" />
          </RowIcon>
          <span className="min-w-0 flex-1 text-sm font-medium text-foreground">
            <T>Use T3 Code on your phone</T>
          </span>
          <CollapsibleTrigger render={<Button variant="ghost-muted" size="xs" />}>
            {open ? gt`Hide` : gt`Set up`}
            <ChevronDownIcon className={cn("size-3.5", open && "rotate-180")} />
          </CollapsibleTrigger>
        </div>
        <CollapsiblePanel>
          <div className="flex items-center gap-8 pt-2 pb-3 pl-8">
            <ol className="min-w-0 flex-1 space-y-5">
              <PhoneStep step={1}>
                <p className="text-sm text-foreground">
                  <T>Scan with your phone to get the app.</T>
                </p>
              </PhoneStep>
              <PhoneStep step={2}>
                <PhoneConnectLink environmentId={environmentId} />
              </PhoneStep>
            </ol>
            {/* One code for both stores: the link opens the store that matches the phone. */}
            <div className="shrink-0 rounded-lg bg-white p-1.5">
              <QRCodeSvg
                value={MOBILE_APP_URL}
                size={124}
                level="M"
                marginSize={2}
                title={gt`T3 Code app for iPhone and Android`}
              />
            </div>
          </div>
        </CollapsiblePanel>
      </Collapsible>
    </WelcomeSection>
  );
}

function PhoneStep({ step, children }: { readonly step: number; readonly children: ReactNode }) {
  return (
    <li className="flex gap-3">
      <span className="w-3 shrink-0 text-sm text-muted-foreground tabular-nums">{step}</span>
      <div className="flex min-w-0 flex-col items-start gap-2">{children}</div>
    </li>
  );
}

function PhoneConnectLink({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const { isLoaded, isSignedIn, userId } = useAuth({ treatPendingAsSignedOut: false });
  const gt = useGT();
  const loadFailed = useClerkLoadFailed();
  const { openAuthPrompt } = useT3ConnectAuthPrompt();
  const linkState = useCloudLinkState(environmentId);
  const refreshLinkState = useEffectEvent(linkState.refresh);
  // The server rechecks the tunnel every 30 s; read its latest result while this panel is open.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 30 s interval that refreshes the cloud link reachability while mounted
  useEffect(() => {
    const interval = window.setInterval(() => refreshLinkState(), 30_000);
    return () => window.clearInterval(interval);
  }, []);
  const link = linkState.data;
  // The phone reaches this computer through its tunnel; older servers leave that flag out.
  const shared =
    link !== null &&
    link.linked &&
    link.linkRevoked !== true &&
    link.cloudUserId === userId &&
    link.managedTunnelActive !== false;
  // The server checks the tunnel on its own; until it has, the result is unknown.
  const reachability = shared ? link.reachability?.status : undefined;
  const settingsLink = (label: string) => (
    <Button variant="outline" size="xs" render={<Link to="/settings/access" />}>
      {label}
    </Button>
  );
  if (isSignedIn && link === null && linkState.isPending) {
    return (
      <p className="text-sm text-muted-foreground">
        <T>Checking T3 Connect…</T>
      </p>
    );
  }
  if (isSignedIn && linkState.error !== null) {
    return (
      <>
        <p className="text-sm text-foreground">
          <T>Could not check T3 Connect.</T>
        </p>
        {settingsLink(gt`Check T3 Connect`)}
      </>
    );
  }
  if (isSignedIn && reachability === "reachable") {
    return (
      <p className="flex gap-1.5 text-sm text-foreground">
        <CheckIcon className="mt-0.5 size-4 shrink-0 text-success-foreground" />
        <T>Your phone can reach this computer. Sign in to the app with the same account.</T>
      </p>
    );
  }
  if (isSignedIn && shared && reachability === undefined) {
    return (
      <p className="text-sm text-foreground">
        <T>T3 Connect is on for this computer. Sign in to the app with the same account.</T>
      </p>
    );
  }
  if (isSignedIn) {
    // Signing in alone does not share this computer, for example after "Not now".
    return (
      <>
        <p className="text-sm text-foreground">
          {shared
            ? gt`T3 Connect is on, but the app cannot reach this computer.`
            : gt`Signed in. Share this computer so the app can reach it.`}
        </p>
        {settingsLink(shared ? gt`Check T3 Connect` : gt`Set up T3 Connect`)}
      </>
    );
  }
  return (
    <>
      <p className="text-sm text-foreground">
        <T>Sign in to T3 Connect here, then in the app with the same account.</T>
      </p>
      {loadFailed ? (
        <Button variant="outline" size="xs" onClick={retryClerkLoad}>
          <T>Retry sign-in</T>
        </Button>
      ) : (
        <Button variant="outline" size="xs" disabled={!isLoaded} onClick={openAuthPrompt}>
          <T>Sign in to T3 Connect</T>
        </Button>
      )}
    </>
  );
}

function TerminalAction({
  name,
  signIn,
  disabled,
  onClick,
}: {
  readonly name: string;
  readonly signIn: boolean;
  readonly disabled: boolean;
  readonly onClick: () => void;
}) {
  const gt = useGT();
  const label = signIn ? gt`Sign in` : gt`Install`;
  return (
    <Button
      size="xs"
      variant="outline"
      aria-label={gt`${{ action: label }}: ${{ agent: name }}`}
      disabled={disabled}
      onClick={onClick}
    >
      <TerminalIcon className="size-3.5" />
      {label}
    </Button>
  );
}

function AgentRow({
  provider,
  state,
  action,
  compact = false,
}: {
  readonly provider: ServerProvider;
  readonly state: ReturnType<typeof welcomeAgentState>;
  readonly action?: ReactNode;
  // A row in the "Add more agents" grid: the button carries the state, so no detail line.
  readonly compact?: boolean;
}) {
  const messages = useMessages();
  const brokenMessage = isBrokenVersion(provider)
    ? (provider.compatibilityAdvisory?.message ?? null)
    : null;
  const detail =
    compact || state === "ready" || state === "checking"
      ? null
      : state === "attention"
        ? (provider.unavailableReason ??
          brokenMessage ??
          provider.message ??
          getProviderSummary(provider, messages).headline)
        : (brokenMessage ?? getProviderSummary(provider, messages).headline);
  return (
    <AgentRowLayout
      provider={provider}
      compact={compact}
      detail={detail}
      trailing={
        state === "ready" ? (
          <ReadyMark />
        ) : state === "checking" ? (
          <span className="text-xs text-muted-foreground">
            <T>Checking…</T>
          </span>
        ) : (
          action
        )
      }
    />
  );
}

function AgentInstallTerminal({
  session,
  onCommandFinished,
  onClose,
}: {
  // A missing tool's fix has no agent, and runs once opened instead of waiting for Enter.
  readonly session: Omit<AgentTerminalSession, "providerInstanceId"> & {
    readonly providerInstanceId?: ProviderInstanceId | undefined;
    readonly run?: boolean;
  };
  readonly onCommandFinished: () => void;
  readonly onClose: () => void;
}) {
  const { agent, command, cwd, environmentId, keybindings, providerInstanceId, run } = session;
  const canOperateTerminal = useEnvironmentScope(environmentId, AuthTerminalOperateScope);
  const gt = useGT();
  const [advancedTypography] = useLocalStorage(
    TYPOGRAPHY_ADVANCED_STORAGE_KEY,
    false,
    Schema.Boolean,
  );
  const openTerminal = useAtomCommand(terminalEnvironment.open, { reportFailure: false });
  const writeTerminal = useAtomCommand(terminalEnvironment.write, { reportFailure: false });
  const closeTerminal = useAtomCommand(terminalEnvironment.close, { reportFailure: false });
  const setupQueueRef = useRef(Promise.resolve());
  const setupGenerationRef = useRef(0);
  const activeSetupGenerationRef = useRef<number | null>(null);
  const [terminalId] = useState(
    () => `onboarding-${providerInstanceId ?? "prerequisite"}-${randomUUID()}`,
  );
  const threadRef = scopeThreadRef(environmentId, AGENT_ONBOARDING_THREAD_ID);
  const [setupAttempt, setSetupAttempt] = useState(0);
  const [setupState, setSetupState] = useState<
    "preparing" | "ready" | "openFailed" | "writeFailed"
  >("preparing");
  const terminalReady = setupState === "ready" || setupState === "writeFailed";
  const commandRunning = useThreadRunningTerminalIds({
    environmentId,
    threadId: AGENT_ONBOARDING_THREAD_ID,
  }).includes(terminalId);
  const commandStartedRef = useRef(false);
  const handleCommandFinished = useEffectEvent(onCommandFinished);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the shell stays open after an install or sign-in, so its command exiting is the only signal to check the agent again
  useEffect(() => {
    if (commandRunning) {
      commandStartedRef.current = true;
    } else if (commandStartedRef.current) {
      commandStartedRef.current = false;
      handleCommandFinished();
    }
  }, [commandRunning]);

  // StrictMode can finish a cancelled open after replacement setup; it must not close or pre-type into that
  // session.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opens the setup PTY, types the command into it, and closes it on cleanup
  useEffect(() => {
    const generation = setupGenerationRef.current + 1;
    setupGenerationRef.current = generation;
    activeSetupGenerationRef.current = generation;
    // oxlint-disable-next-line react/set-state-in-effect -- A retry or a new command reopens the terminal, which shows as preparing until the open settles.
    setSetupState("preparing");

    setupQueueRef.current = setupQueueRef.current.then(async () => {
      if (activeSetupGenerationRef.current !== generation) return;
      if (!readEnvironmentScope(environmentId, AuthTerminalOperateScope)) {
        setSetupState("openFailed");
        return;
      }
      const opened = await openTerminal({
        environmentId,
        input: {
          threadId: AGENT_ONBOARDING_THREAD_ID,
          terminalId,
          cwd,
          ...(providerInstanceId ? { providerInstanceId } : {}),
        },
      });
      if (opened._tag !== "Success") {
        if (activeSetupGenerationRef.current === generation) setSetupState("openFailed");
        return;
      }

      if (activeSetupGenerationRef.current !== generation) return;
      if (!readEnvironmentScope(environmentId, AuthTerminalOperateScope)) {
        setSetupState("writeFailed");
        return;
      }

      const wrote = await writeTerminal({
        environmentId,
        input: {
          threadId: AGENT_ONBOARDING_THREAD_ID,
          terminalId,
          data: run ? `${command}\r` : command,
        },
      });
      if (activeSetupGenerationRef.current !== generation) return;
      setSetupState(wrote._tag === "Success" ? "ready" : "writeFailed");
    });

    // Revocation leaves the PTY running; close only while terminal access remains.
    return () => {
      if (activeSetupGenerationRef.current === generation) {
        activeSetupGenerationRef.current = null;
      }
      setupQueueRef.current = setupQueueRef.current.then(async () => {
        if (!readEnvironmentScope(environmentId, AuthTerminalOperateScope)) return;
        await closeTerminal({
          environmentId,
          input: { threadId: AGENT_ONBOARDING_THREAD_ID, terminalId, deleteHistory: true },
        });
      });
    };
  }, [
    closeTerminal,
    command,
    cwd,
    environmentId,
    openTerminal,
    providerInstanceId,
    run,
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- Retry bumps setupAttempt to open the terminal again.
    setupAttempt,
    terminalId,
    writeTerminal,
  ]);

  return (
    <div
      data-thread-terminal-drawer
      className="mt-4 overflow-hidden rounded-lg border border-border/70 bg-background text-foreground"
    >
      <div className="flex items-center justify-between border-b border-border/60 bg-background/60 px-3 py-1.5">
        <span className="text-2xs font-medium text-muted-foreground">
          {!canOperateTerminal ? (
            gt`This connection cannot control terminals.`
          ) : setupState === "writeFailed" ? (
            <T>
              Run{" "}
              <code className="rounded bg-muted px-1 font-mono">
                <Var>{command}</Var>
              </code>{" "}
              in this terminal.
            </T>
          ) : setupState === "ready" ? (
            run ? (
              gt`Follow any prompts in this terminal.`
            ) : (
              gt`Review the command, then press Enter to run it.`
            )
          ) : setupState === "openFailed" ? (
            gt`Could not open the setup terminal.`
          ) : (
            gt`Preparing command...`
          )}
        </span>
        <div className="flex items-center gap-1">
          {setupState === "openFailed" ? (
            <Button
              size="xs"
              variant="ghost"
              disabled={!canOperateTerminal}
              onClick={() => {
                if (readEnvironmentScope(environmentId, AuthTerminalOperateScope)) {
                  setSetupAttempt((value) => value + 1);
                }
              }}
            >
              <T>Retry</T>
            </Button>
          ) : null}
          <Button size="xs" variant="ghost-muted" onClick={onClose}>
            <T>Close</T>
          </Button>
        </div>
      </div>
      <div className="h-64">
        {terminalReady ? (
          <TerminalViewport
            threadRef={threadRef}
            threadId={AGENT_ONBOARDING_THREAD_ID}
            terminalId={terminalId}
            terminalLabel={gt`Set up ${{ agent }}`}
            cwd={cwd}
            {...(providerInstanceId ? { providerInstanceId } : {})}
            advancedTypography={advancedTypography}
            onSessionExited={onClose}
            autoFocus
            visible
            keybindings={keybindings}
          />
        ) : null}
      </div>
    </div>
  );
}

const IMPORT_PERMISSION_MESSAGE = msg("This connection cannot import projects or thread history.");

// Creates the selected projects, then imports each one's agent history. Owns retry state so a
// second Start resumes instead of recreating projects.
function useProjectImport({
  scans,
  importSelection,
  onImportSelectionChange,
  isImporting,
  setIsImporting,
  holdPageRef,
  onDone,
}: {
  readonly scans: ReturnType<typeof useProjectScans>;
  readonly importSelection: WelcomeImportSelection | null;
  readonly onImportSelectionChange: (next: WelcomeImportSelection) => void;
  readonly isImporting: boolean;
  readonly setIsImporting: (value: boolean) => void;
  // Blocks leaving the page; onDone releases it before landing.
  readonly holdPageRef: { current: boolean };
  readonly onDone: (
    projectRef?: ScopedProjectRef,
    importWarning?: string,
    importedThreadCount?: number,
  ) => Promise<boolean>;
}) {
  const writableEnvironments = useEnvironmentsWithScope(scans, AuthOrchestrationOperateScope);
  const gt = useGT();
  const createProject = useAtomCommand(projectEnvironment.create, { reportFailure: false });
  const importThreads = useAtomCommand(agentSessionImport, { reportFailure: false });
  const importWarningRef = useRef("");
  // Per project, so a retry that skips finished projects still counts their threads.
  const importedThreadsRef = useRef(new Map<string, number>());
  const importedProjectsRef = useRef(new Map<string, ScopedProjectRef>());
  const projectsWithImportedHistoryRef = useRef(new Map<string, ScopedProjectRef>());
  const lastImportSelectionRef = useRef<ReadonlyArray<string>>([]);
  const projectAttemptsRef = useRef(
    new Map<string, { readonly projectId: ProjectId; readonly commandId: CommandId }>(),
  );
  const importGenerationRef = useRef(0);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- bumps the import generation on mount and unmount so in-flight imports drop stale results
  useEffect(() => {
    importGenerationRef.current += 1;
    return () => {
      importGenerationRef.current += 1;
    };
  }, []);

  const { available: candidates, recent: recentActive } = partitionOnboardingProjects(
    scans.flatMap((scan) =>
      (scan.data?.candidates ?? []).map((candidate) => ({
        ...candidate,
        environmentId: scan.environmentId,
        key: onboardingProjectKey(scan.environmentId, candidate.path),
      })),
    ),
  );
  // Projects already in T3 Code stay in the list, but reopening the page does not import their
  // history again unless the user picks them. The scan can be 30 s old, so the live list decides.
  const projects = useProjects();
  const isNewProject = isNewOnboardingProject(projects);
  const isNew = (candidate: ImportCandidate) => isNewProject(candidate.environmentId, candidate);
  const recent = recentActive.filter(isNew);
  const recentKeys = new Set(recent.map((candidate) => candidate.key));
  const knownKeys = new Set(importSelection?.knownKeys);
  const pickedKeys = new Set(importSelection?.keys);
  const selected = importSelection?.optedOut
    ? []
    : candidates.filter((candidate) =>
        knownKeys.has(candidate.key)
          ? pickedKeys.has(candidate.key)
          : recentKeys.has(candidate.key),
      );
  const selectedKeys = new Set(selected.map((candidate) => candidate.key));
  const setSelectedKeys = (keys: ReadonlySet<string>, { optedOut = false } = {}) =>
    onImportSelectionChange({
      knownKeys: candidates.map((candidate) => candidate.key),
      keys: [...keys],
      optedOut,
    });

  const canWrite = scans.every((scan) => writableEnvironments.has(scan.environmentId));
  const canImport = selected.every((candidate) =>
    writableEnvironments.has(candidate.environmentId),
  );
  const visibleImportError = canWrite && canImport ? "" : IMPORT_PERMISSION_MESSAGE;

  const importedThreadTotal = () =>
    lastImportSelectionRef.current.reduce(
      (total, key) => total + (importedThreadsRef.current.get(key) ?? 0),
      0,
    );

  const finishAfterImport = () => {
    const projectRef = resolveOnboardingLandingProject(
      lastImportSelectionRef.current,
      projectsWithImportedHistoryRef.current,
      importedProjectsRef.current,
    );
    // Busy until setup is saved, so Start cannot run the import again meanwhile.
    setIsImporting(true);
    if (projectRef === undefined) {
      void onDone(undefined, importWarningRef.current, importedThreadTotal()).then((completed) => {
        if (!completed) setIsImporting(false);
      });
      return;
    }
    holdPageRef.current = true;
    const importGeneration = importGenerationRef.current;
    // waitForProject gives up after its timeout, so a project that never reaches the client
    // still finishes setup, just without landing in it.
    void waitForProject(projectRef)
      .then(
        () => projectRef,
        () => undefined,
      )
      .then(async (landing) => {
        if (importGeneration !== importGenerationRef.current) {
          holdPageRef.current = false;
          return;
        }
        const completed = await onDone(landing, importWarningRef.current, importedThreadTotal());
        if (!completed) setIsImporting(false);
      });
  };

  const runImport = async (selection: typeof candidates) => {
    if (isImporting) return;
    const hasAccess = () =>
      selection.every((candidate) =>
        readEnvironmentScope(candidate.environmentId, AuthOrchestrationOperateScope),
      );
    // The permission message shows from the session's scopes.
    const stopForDeniedAccess = () => setIsImporting(false);
    if (!hasAccess()) {
      stopForDeniedAccess();
      return;
    }
    setIsImporting(true);
    importWarningRef.current = "";
    lastImportSelectionRef.current = selection.map((candidate) => candidate.key);
    const importGeneration = importGenerationRef.current;
    const importedThreads = importedThreadsRef.current;
    const importedProjects = importedProjectsRef.current;
    const projectAttempts = projectAttemptsRef.current;
    let importedProjectsCount =
      importedProjects.size > 0
        ? selection.filter((candidate) => importedProjects.has(candidate.key)).length
        : 0;
    let skippedThreadCount = 0;
    const refreshEnvironments = new Set<EnvironmentId>();
    // Resolves false when the run stopped early: a newer run, an unmount, or lost access.
    const importEach = async () => {
      for (const candidate of selection) {
        const { environmentId } = candidate;
        if (importGeneration !== importGenerationRef.current) return false;
        if (!hasAccess()) {
          stopForDeniedAccess();
          return false;
        }
        if (importedProjects.has(candidate.key)) continue;
        let projectId = resolveOnboardingProjectId(readProjects(), environmentId, candidate);
        if (projectId === null) {
          let attempt = projectAttempts.get(candidate.key);
          if (attempt === undefined) {
            const nextProjectId = newProjectId();
            attempt = {
              projectId: nextProjectId,
              commandId: CommandId.make(`onboarding:project:create:${nextProjectId}`),
            };
            projectAttempts.set(candidate.key, attempt);
          }
          projectId = attempt.projectId;
          const result = await createProject({
            environmentId,
            input: {
              projectId,
              commandId: attempt.commandId,
              title: candidate.title,
              workspaceRoot: candidate.path,
              createWorkspaceRootIfMissing: false,
              defaultModelSelection: null,
            },
          });
          if (importGeneration !== importGenerationRef.current) return false;
          if (result._tag !== "Success") {
            if (!isAtomCommandInterrupted(result)) {
              projectAttempts.delete(candidate.key);
              refreshEnvironments.add(environmentId);
            }
            continue;
          }
        }

        if (!hasAccess()) {
          stopForDeniedAccess();
          return false;
        }
        const threadImportResult = await importThreads({
          environmentId,
          input: { projectId, expectedWorkspaceRoot: candidate.path },
        });
        if (importGeneration !== importGenerationRef.current) return false;
        if (threadImportResult._tag === "Success") {
          importedThreads.set(
            candidate.key,
            (importedThreads.get(candidate.key) ?? 0) + threadImportResult.value.importedCount,
          );
          skippedThreadCount += threadImportResult.value.skippedCount;
          if (threadImportResult.value.importedCount > 0) {
            projectsWithImportedHistoryRef.current.set(
              candidate.key,
              scopeProjectRef(environmentId, projectId),
            );
          }
          if (threadImportResult.value.skippedCount === 0) {
            importedProjectsCount += 1;
            importedProjects.set(candidate.key, scopeProjectRef(environmentId, projectId));
          }
        } else if (!isAtomCommandInterrupted(threadImportResult)) {
          projectAttempts.delete(candidate.key);
          refreshEnvironments.add(environmentId);
        }
      }
      return true;
    };
    holdPageRef.current = true;
    const completed = await importEach().finally(() => {
      holdPageRef.current = false;
    });
    if (!completed) return;
    for (const scan of scans) {
      if (refreshEnvironments.has(scan.environmentId)) scan.refresh();
    }
    setIsImporting(false);
    const importedThreadCount = importedThreadTotal();
    if (importedProjectsCount < selection.length) {
      if (importedThreadCount > 0 && skippedThreadCount > 0) {
        importWarningRef.current = `${gt`${plural(
          { count: importedThreadCount },
          {
            one: part`Imported ${{ count: importedThreadCount }} thread.`,
            other: part`Imported ${{ count: importedThreadCount }} threads.`,
          },
        )}`} ${gt`${plural(
          { count: skippedThreadCount },
          {
            one: part`${{ count: skippedThreadCount }} thread could not be imported.`,
            other: part`${{ count: skippedThreadCount }} threads could not be imported.`,
          },
        )}`}`;
      } else if (skippedThreadCount > 0) {
        importWarningRef.current = gt`${plural(
          { count: skippedThreadCount },
          {
            one: part`${{ count: skippedThreadCount }} thread could not be imported.`,
            other: part`${{ count: skippedThreadCount }} threads could not be imported.`,
          },
        )}`;
      } else if (importedThreadCount > 0) {
        importWarningRef.current = gt`${plural(
          { count: importedThreadCount },
          {
            one: part`Imported ${{ count: importedThreadCount }} thread. Some thread history could not be imported.`,
            other: part`Imported ${{ count: importedThreadCount }} threads. Some thread history could not be imported.`,
          },
        )}`;
      } else {
        importWarningRef.current = gt`Could not import thread history.`;
      }
    }
    finishAfterImport();
  };

  return {
    canWrite,
    candidates,
    isNew,
    recent,
    selected,
    selectedKeys,
    setSelectedKeys,
    visibleImportError,
    runImport,
    finishAfterImport,
  };
}

type ImportCandidate = AgentSessionProjectCandidate & {
  readonly environmentId: EnvironmentId;
  readonly key: string;
};

function ImportCandidateList({
  candidates,
  selectedKeys,
  onSelectionChange,
}: {
  readonly candidates: ReadonlyArray<ImportCandidate>;
  readonly selectedKeys: ReadonlySet<string>;
  readonly onSelectionChange: (next: ReadonlySet<string>) => void;
}) {
  const { repositories, other } = groupOnboardingProjects(candidates);
  const setKeys = (keys: ReadonlyArray<string>, checked: boolean) => {
    const next = new Set(selectedKeys);
    for (const key of keys) {
      if (checked) next.add(key);
      else next.delete(key);
    }
    onSelectionChange(next);
  };
  const otherSelected = other.filter((candidate) => selectedKeys.has(candidate.key)).length;
  const gt = useGT();

  return (
    <>
      {repositories.map((group) => (
        <ImportRepositoryGroup
          key={group.key}
          group={group}
          selectedKeys={selectedKeys}
          onToggle={setKeys}
        />
      ))}
      {other.length > 0 ? (
        <Collapsible>
          <div className="flex items-center gap-2.5 rounded-md px-2 py-1.5 hover:bg-muted/40">
            <Checkbox
              checked={otherSelected === other.length}
              indeterminate={otherSelected > 0 && otherSelected < other.length}
              onCheckedChange={(checked) =>
                setKeys(
                  other.map((candidate) => candidate.key),
                  checked === true,
                )
              }
            />
            <CollapsibleTrigger className="group flex min-w-0 flex-1 items-center gap-1.5 text-left">
              <ChevronRightIcon className="size-3.5 shrink-0 text-muted-foreground transition-transform group-data-panel-open:rotate-90" />
              <span className="truncate text-sm text-muted-foreground">
                <T>Other folders</T>
              </span>
              <span className="ml-auto shrink-0 text-xs text-muted-foreground tabular-nums">
                {gt`${plural(
                  { count: other.length },
                  {
                    one: part`${{ count: other.length }} folder`,
                    other: part`${{ count: other.length }} folders`,
                  },
                )}`}
              </span>
            </CollapsibleTrigger>
          </div>
          <CollapsiblePanel>
            {other.map((candidate) => (
              <ImportCandidateRow
                key={candidate.key}
                candidate={candidate}
                path={candidate.path}
                nested
                checked={selectedKeys.has(candidate.key)}
                onCheckedChange={(checked) => setKeys([candidate.key], checked)}
              />
            ))}
          </CollapsiblePanel>
        </Collapsible>
      ) : null}
    </>
  );
}

function ImportRepositoryGroup({
  group,
  selectedKeys,
  onToggle,
}: {
  readonly group: OnboardingProjectGroup<ImportCandidate>;
  readonly selectedKeys: ReadonlySet<string>;
  readonly onToggle: (keys: ReadonlyArray<string>, checked: boolean) => void;
}) {
  const keys = group.candidates.map((candidate) => candidate.key);
  const selectedCount = keys.filter((key) => selectedKeys.has(key)).length;
  const single = group.candidates.length === 1;
  const only = group.candidates[0];
  if (single && only !== undefined) {
    return (
      <ImportCandidateRow
        candidate={only}
        label={group.label}
        path={only.path}
        checked={selectedKeys.has(only.key)}
        onCheckedChange={(checked) => onToggle([only.key], checked)}
      />
    );
  }
  return (
    <Collapsible defaultOpen>
      <div className="flex items-center gap-2.5 rounded-md px-2 py-1.5 hover:bg-muted/40">
        <Checkbox
          checked={selectedCount === keys.length}
          indeterminate={selectedCount > 0 && selectedCount < keys.length}
          onCheckedChange={(checked) => onToggle(keys, checked === true)}
        />
        <CollapsibleTrigger className="group flex min-w-0 flex-1 items-center gap-1.5 text-left">
          <ChevronRightIcon className="size-3.5 shrink-0 text-muted-foreground transition-transform group-data-panel-open:rotate-90" />
          <span className="truncate text-sm font-medium">{group.label}</span>
          <ImportRowMeta
            sources={[...new Set(group.candidates.flatMap((c) => c.sources))]}
            threadCount={group.threadCount}
            lastActiveAt={group.lastActiveAt}
          />
        </CollapsibleTrigger>
      </div>
      <CollapsiblePanel>
        {group.candidates.map((candidate) => (
          <ImportCandidateRow
            key={candidate.key}
            candidate={candidate}
            path={candidate.path}
            nested
            checked={selectedKeys.has(candidate.key)}
            onCheckedChange={(checked) => onToggle([candidate.key], checked)}
          />
        ))}
      </CollapsiblePanel>
    </Collapsible>
  );
}

function ProjectPathText({
  path,
  className,
}: {
  readonly path: string;
  readonly className?: string;
}) {
  const { name, parent } = splitOnboardingProjectPath(path);
  return (
    <span className={cn("flex min-w-0 items-baseline font-mono", className)}>
      {parent.length > 0 ? <span className="truncate">{parent}</span> : null}
      <span className="max-w-full shrink-0 truncate">{name}</span>
    </span>
  );
}

function ImportCandidateRow({
  candidate,
  label,
  path,
  nested = false,
  checked,
  onCheckedChange,
}: {
  readonly candidate: ImportCandidate;
  readonly label?: string;
  readonly path?: string;
  readonly nested?: boolean;
  readonly checked: boolean;
  readonly onCheckedChange: (checked: boolean) => void;
}) {
  return (
    <label
      className={cn(
        "flex cursor-pointer items-center gap-2.5 rounded-md px-2 py-1.5 hover:bg-muted/40 has-disabled:cursor-default",
        nested && "pl-8",
      )}
    >
      <Checkbox checked={checked} onCheckedChange={(value) => onCheckedChange(value === true)} />
      <SharedTooltipTrigger
        render={<span className="flex min-w-0 flex-1 items-baseline gap-2 truncate" />}
        label={candidate.path}
        variant="path"
      >
        {label !== undefined ? <span className="truncate text-sm font-medium">{label}</span> : null}
        {path !== undefined ? (
          <ProjectPathText
            path={path}
            className={label === undefined ? "text-xs" : "text-2xs text-muted-foreground"}
          />
        ) : null}
      </SharedTooltipTrigger>
      <ImportRowMeta
        sources={nested ? null : candidate.sources}
        threadCount={candidate.threadCount}
        lastActiveAt={candidate.lastActiveAt}
      />
    </label>
  );
}

const IMPORT_SOURCE_NAMES: Record<AgentSessionSource, string> = {
  claudeAgent: "Claude Code",
  codex: "Codex",
  pi: "Pi",
};
// The scan reads only agents that are turned on, so name only those.
function useImportSourcesLabel(environmentId: EnvironmentId) {
  const providers = useAtomValue(serverEnvironment.providersValueAtom(environmentId));
  const sources = AgentSessionSource.literals.filter((source) =>
    providers?.some((provider) => provider.enabled && provider.driver === source),
  );
  return {
    count: sources.length,
    label: new Intl.ListFormat(useLocale(), { type: "conjunction" }).format(
      sources.map((source) => IMPORT_SOURCE_NAMES[source]),
    ),
  };
}

function ImportRowMeta({
  sources,
  threadCount,
  lastActiveAt,
}: {
  readonly sources: ReadonlyArray<AgentSessionSource> | null;
  readonly threadCount: number;
  readonly lastActiveAt: string | null;
}) {
  const gt = useGT();
  const messages = useMessages();
  const relative =
    lastActiveAt === null ? null : formatRelativeTime(lastActiveAt, undefined, messages);
  const age =
    relative === null
      ? ""
      : relative.suffix === null
        ? gt({ context: "relative time" })`now`
        : relative.value;
  return (
    <span className="ml-auto grid shrink-0 grid-cols-[1rem_1rem_1rem_2.5rem_2.25rem] items-center gap-x-1 text-xs text-muted-foreground tabular-nums">
      {AgentSessionSource.literals.map((source) => (
        <span key={source} className="flex size-4 items-center justify-center">
          {sources?.includes(source) ? (
            <span role="img" aria-label={IMPORT_SOURCE_NAMES[source]}>
              <ProviderInstanceIcon
                driverKind={ProviderDriverKind.make(source)}
                displayName={IMPORT_SOURCE_NAMES[source]}
                iconClassName="size-3"
              />
            </span>
          ) : null}
        </span>
      ))}
      <span className="text-right">{threadCount}</span>
      <span className="text-right whitespace-nowrap">{age}</span>
    </span>
  );
}

/** The desktop app links `t3` on a fresh install; this puts its folder on PATH when it is not. */
function CliPathSetup() {
  const { state, busy, run } = useDesktopCliCommand();
  const setup = state?.pathSetup;
  if (!setup) return null;
  return (
    <div className="flex min-h-10 items-center gap-3">
      <RowIcon>
        <TerminalIcon className="size-4" />
      </RowIcon>
      <p className="min-w-0 flex-1 text-sm text-muted-foreground">
        {setup.added ? (
          <T>
            Added to <Var>{setup.file}</Var>. Open a new terminal to use{" "}
            <code className="font-mono">t3</code>.
          </T>
        ) : (
          <T>
            Use <code className="font-mono">t3</code> from any terminal. Adds one line to{" "}
            <Var>{setup.file}</Var>.
          </T>
        )}
      </p>
      {setup.added ? null : (
        <Button size="xs" variant="outline" disabled={busy} onClick={() => run("addToPath")}>
          <T>Add to PATH</T>
        </Button>
      )}
    </div>
  );
}
