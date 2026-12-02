import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  LABSERVANT_SOURCE_TARGET,
  type EnvironmentId,
  type LabServantAction,
  type LabServantBrowser,
  type LabServantCapabilities,
  type LabServantDevStatus,
  type LabServantEnabledSnapshot,
  type LabServantEnvironmentStatus,
} from "@t3tools/contracts";
import { msg, T, useGT, useMessages } from "gt-react";
import {
  ArrowLeftIcon,
  CodeIcon,
  DatabaseIcon,
  DownloadIcon,
  FolderOpenIcon,
  KeyRoundIcon,
  PanelRightOpenIcon,
  PlayIcon,
  RotateCwIcon,
  SquareIcon,
  TerminalSquareIcon,
} from "lucide-react";
import { useState } from "react";

import { openUrlInPreview } from "../../../browser/openFileInPreview";
import { useOpenInPreferredEditor } from "../../../editorPreferences";
import { m } from "../../../i18n/messages";
import { cn } from "../../../lib/utils";
import { useServerConfigs } from "../../../state/entities";
import { previewEnvironment } from "../../../state/preview";
import { serverEnvironment } from "../../../state/server";
import { useEnvironmentScope } from "../../../state/session";
import { useAtomCommand } from "../../../state/use-atom-command";
import { RelativeTime } from "../../RelativeTime";
import { Badge } from "../../ui/badge";
import { Button } from "../../ui/button";
import { toastManager } from "../../ui/toast";
import { LabServantBrowserActions, LaunchButton } from "../LabServantBrowserActions";
import { labservantPaneTabs } from "../labservantPage.logic";
import { useLabServantSnapshot } from "../labservantState";
import { openLabServantUrl } from "../labservantUi";
import { type LabServantDialog, LabServantDialogs } from "./LabServantDialogs";
import {
  labservantActionState,
  labservantClientName,
  labservantDevRunning,
  type LabServantHealthFix,
  type LabServantMenuContext,
  type LabServantSection,
  labservantSections,
  type LabServantTab,
  type LabServantTargetView,
  labservantTargetView,
} from "./labservantEnvironment.logic";
import { LabServantGitSection } from "./LabServantGitSection";
import { LabServantHealthSection } from "./LabServantHealthSection";
import { LabServantLogsSection } from "./LabServantLogsSection";
import { LabServantMessage } from "./LabServantMessage";
import { LabServantOutput } from "./LabServantOutput";
import { LabServantSettingsSection } from "./LabServantSettingsSection";
import { LabServantTasksSection } from "./LabServantTasksSection";
import { useLabServantThread } from "./labservantThreadContext";
import { useLabServantAct } from "./useLabServantCommands";

export interface LabServantEnvironmentSectionsProps {
  readonly environmentId: EnvironmentId;
  /** An environment record id, or `"source"`. */
  readonly target: string;
  readonly tab?: LabServantTab;
  readonly onTab?: (tab: LabServantTab) => void;
  readonly onBack?: () => void;
  /** Switches to the Logs tab. */
  readonly onViewLogs?: () => void;
}

const STATUS_LABELS: Record<LabServantEnvironmentStatus, string> = {
  creating: msg("Creating"),
  ready: msg("Ready"),
  failed: msg("Failed"),
  removing: msg("Removing"),
};

const DEV_STATUS_LABELS: Record<LabServantDevStatus, string> = {
  starting: msg("starting", { $context: "dev stack status" }),
  running: msg("running", { $context: "dev stack status" }),
  stopping: msg("stopping", { $context: "dev stack status" }),
  stopped: msg("stopped", { $context: "dev stack status" }),
  failed: msg("failed", { $context: "dev stack status" }),
  restarting: msg("restarting", { $context: "dev stack status" }),
};

const STATUS_BADGES = {
  creating: "info",
  ready: "success",
  failed: "error",
  removing: "warning",
} as const;

const TAB_LABELS: Record<LabServantTab, string> = {
  health: msg("Health", { $context: "tab: a LabServant environment's health checks" }),
  git: msg("Git", { $context: "tab" }),
  tasks: msg("Tasks & tools", { $context: "tab: LabServant routines and project tasks" }),
  logs: msg("Logs", { $context: "tab: application log files" }),
  settings: msg("Settings", { $context: "tab: a LabServant environment's own settings" }),
};

const SECTION_LABELS: Record<Exclude<LabServantSection, "status">, string> = {
  health: msg("Health"),
  git: msg("Git"),
  tasks: msg("Tasks & tools"),
  logs: msg("Logs"),
  settings: msg("Settings"),
};

/** Status header, section tabs, and active content for one LabServant target. */
export function LabServantEnvironmentSections(props: LabServantEnvironmentSectionsProps) {
  const gt = useGT();
  const settings = useServerConfigs().get(props.environmentId)?.settings.labservant;
  const enabled = settings?.enabled === true;
  const live = useLabServantSnapshot(props.environmentId);
  const snapshot = enabled ? live.data : null;
  if (enabled && snapshot === null) {
    return live.error !== null ? (
      <LabServantMessage title={gt("LabServant unavailable")}>{live.error}</LabServantMessage>
    ) : (
      <LabServantMessage title={gt("Loading LabServant…")} />
    );
  }
  if (snapshot === null || !snapshot.enabled) {
    return (
      <LabServantMessage title={gt("LabServant is turned off")}>
        <T>Turn it on for this server in Settings → Labs.</T>
      </LabServantMessage>
    );
  }
  const view = labservantTargetView(snapshot, props.target);
  if (view === null) {
    return (
      <LabServantMessage title={gt("Environment not found")}>
        <T>It may have been removed.</T>
      </LabServantMessage>
    );
  }
  return (
    <EnvironmentSections
      key={props.target}
      environmentId={props.environmentId}
      snapshot={snapshot}
      view={view}
      browser={settings?.browser ?? "default"}
      tab={props.tab}
      onTab={props.onTab}
      onBack={props.onBack}
      onViewLogs={props.onViewLogs}
    />
  );
}

function EnvironmentSections(props: {
  readonly environmentId: EnvironmentId;
  readonly snapshot: LabServantEnabledSnapshot;
  readonly view: LabServantTargetView;
  readonly browser: LabServantBrowser;
  readonly tab: LabServantTab | undefined;
  readonly onTab: ((tab: LabServantTab) => void) | undefined;
  readonly onBack: (() => void) | undefined;
  readonly onViewLogs: (() => void) | undefined;
}) {
  const { environmentId, snapshot, view } = props;
  const gt = useGT();
  const resolve = useMessages();
  const thread = useLabServantThread();
  const { canAct, act } = useLabServantAct(environmentId);
  const availableEditors =
    useAtomValue(serverEnvironment.configValueAtom(environmentId))?.availableEditors ?? [];
  const canOperateEditor = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const openInEditor = useOpenInPreferredEditor(environmentId, availableEditors, view.path);
  const openPreview = useAtomCommand(previewEnvironment.open, { reportFailure: false });
  const [dialog, setDialog] = useState<LabServantDialog | null>(null);
  const [devOutputOpen, setDevOutputOpen] = useState(false);
  const [localTab, setLocalTab] = useState<LabServantTab | undefined>(props.tab);

  const tabs = labservantPaneTabs(view.environment);
  const requestedTab = props.onTab !== undefined ? props.tab : localTab;
  const activeTab =
    requestedTab !== undefined && tabs.includes(requestedTab) ? requestedTab : tabs[0];
  const selectTab = (next: LabServantTab) => {
    if (props.onTab !== undefined) props.onTab(next);
    else setLocalTab(next);
  };
  const viewLogs =
    props.onViewLogs ?? (tabs.includes("logs") ? () => selectTab("logs") : undefined);

  const context: LabServantMenuContext = {
    view,
    capabilities: snapshot.capabilities,
    canAct,
    canOpenEditor: canOperateEditor && availableEditors.length > 0,
  };
  const fire = (action: LabServantAction) => void act(action);

  const openUrl = async (url: string) => {
    if (thread !== null) {
      const result = await openUrlInPreview({ threadRef: thread.threadRef, url, openPreview });
      if (result._tag === "Success") return;
    }
    // A browser that failed to open falls back to the system one.
    openLabServantUrl(url);
  };
  const openSite = () => {
    if (view.siteUrl !== null) void openUrl(view.siteUrl);
  };
  const openLoginLink = async () => {
    const result = await act({ _tag: "loginLink", environmentId: view.target });
    if (result?._tag === "url") void openUrl(result.url);
  };
  const openEditor = async () => {
    const result = await openInEditor(view.path);
    if (result._tag === "Success") return;
    const error = squashAtomCommandFailure(result);
    toastManager.add({
      type: "error",
      title: gt("Couldn't open the editor"),
      description: thrownErrorMessage(error, m) ?? undefined,
    });
  };
  const onHealthFix = async (fix: LabServantHealthFix) => {
    const environment = view.environment;
    switch (fix) {
      case "migrate":
        fire({ _tag: "environment.routine", target: view.target, routine: "migrate" });
        return;
      case "viewLogs":
        viewLogs?.();
        return;
      case "startDev":
        if (environment === null) return;
        fire({ _tag: "dev", environmentId: environment.id, op: "start" });
        setDevOutputOpen(true);
        return;
      case "stopDev":
        if (environment === null) return;
        fire({ _tag: "dev", environmentId: environment.id, op: "stop" });
        return;
      case "syncEnv":
        if ((await act({ _tag: "environment.syncEnv", target: view.target })) !== null) {
          fire({ _tag: "health.refresh", environmentId: view.target });
        }
        return;
      case "changeClient":
        setDialog({ kind: "changeClient" });
        return;
      case "refresh":
        fire({ _tag: "health.refresh", environmentId: view.target });
        return;
    }
  };

  const devRunning = view.environment !== null && labservantDevRunning(view.environment);
  const sections = labservantSections(view, activeTab);
  const renderSection = (section: Exclude<LabServantSection, "status">) => {
    switch (section) {
      case "health":
        return (
          <LabServantHealthSection
            environmentId={environmentId}
            context={context}
            devRunning={devRunning}
            canViewLogs={viewLogs !== undefined}
            onFix={(fix) => void onHealthFix(fix)}
          />
        );
      case "git":
        return (
          <LabServantGitSection
            environmentId={environmentId}
            view={view}
            canAct={canAct}
            act={fire}
            openDialog={setDialog}
          />
        );
      case "tasks":
        return (
          <LabServantTasksSection
            context={context}
            tasks={snapshot.tasks}
            act={fire}
            openDialog={setDialog}
          />
        );
      case "logs":
        return (
          <LabServantLogsSection
            environmentId={environmentId}
            target={view.target}
            visible={thread?.visible ?? true}
          />
        );
      case "settings":
        return view.environment === null ? null : (
          <LabServantSettingsSection
            environmentId={environmentId}
            environment={view.environment}
            context={context}
            canAct={canAct}
            act={act}
            openDialog={setDialog}
          />
        );
    }
  };

  return (
    <div className="flex min-h-full w-full min-w-0 flex-1 flex-col">
      <div className="w-full max-w-4xl min-w-0">
        <TargetHeader
          environmentId={environmentId}
          view={view}
          context={context}
          capabilities={snapshot.capabilities}
          browser={props.browser}
          canAct={canAct}
          devRunning={devRunning}
          canOpenTerminal={thread?.openTerminal != null}
          canOpenPreview={thread !== null}
          act={fire}
          onBack={props.onBack}
          onOpenEditor={() => void openEditor()}
          onOpenTerminal={() => thread?.openTerminal?.()}
          onOpenPreview={openSite}
          onOpenPreviewLogin={() => void openLoginLink()}
          devOutputOpen={devOutputOpen}
          onDevOutputOpenChange={setDevOutputOpen}
        />
      </div>
      <div className="sticky top-0 z-10 border-y bg-background">
        <div
          role="tablist"
          aria-label={gt("Environment sections")}
          className="flex w-full max-w-4xl min-w-0 gap-1 overflow-x-auto px-3 py-1.5"
        >
          {tabs.map((candidate) => (
            <button
              key={candidate}
              type="button"
              role="tab"
              aria-selected={candidate === activeTab}
              className={cn(
                "inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium",
                candidate === activeTab
                  ? "bg-muted text-foreground"
                  : "text-muted-foreground hover:bg-muted/50 hover:text-foreground",
              )}
              onClick={() => selectTab(candidate)}
            >
              <span>{resolve(TAB_LABELS[candidate])}</span>
              {candidate === "logs" &&
              view.health !== undefined &&
              view.health.errorsLastHour > 0 ? (
                <Badge size="sm" variant="error">
                  {view.health.errorsLastHour}
                </Badge>
              ) : null}
            </button>
          ))}
        </div>
      </div>
      <div role="tabpanel" className="w-full max-w-4xl min-w-0 flex-1 px-4 py-3">
        {sections
          .filter((section) => section !== "status")
          .map((section) => (
            <section key={section} aria-label={resolve(SECTION_LABELS[section])}>
              {renderSection(section)}
            </section>
          ))}
      </div>
      <LabServantDialogs
        environmentId={environmentId}
        view={view}
        dialog={dialog}
        onClose={() => setDialog(null)}
        act={act}
      />
    </div>
  );
}

function TargetHeader(props: {
  readonly environmentId: EnvironmentId;
  readonly view: LabServantTargetView;
  readonly context: LabServantMenuContext;
  readonly capabilities: LabServantCapabilities;
  readonly browser: LabServantBrowser;
  readonly canAct: boolean;
  readonly devRunning: boolean;
  readonly canOpenTerminal: boolean;
  readonly canOpenPreview: boolean;
  readonly act: (action: LabServantAction) => void;
  readonly onBack: (() => void) | undefined;
  readonly onOpenEditor: () => void;
  readonly onOpenTerminal: () => void;
  readonly onOpenPreview: () => void;
  readonly onOpenPreviewLogin: () => void;
  readonly devOutputOpen: boolean;
  readonly onDevOutputOpenChange: (open: boolean) => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const { view, context } = props;
  const env = view.environment;
  const [jobOutputOpen, setJobOutputOpen] = useState(false);
  const job = view.activeJob;
  // The newest finished job's failure stays visible until another job starts.
  const failedJob = job === null && view.lastJob?.status === "failed" ? view.lastJob : null;
  const devActive = env?.dev !== undefined && env.dev.status !== "stopped";
  return (
    <section aria-label={gt("Status")} className="flex flex-col gap-2 px-4 py-3">
      <div className="flex flex-wrap items-center gap-2">
        {props.onBack !== undefined ? (
          <Button
            size="icon-xs"
            variant="ghost"
            className="-ms-1.5 @3xl:hidden"
            onClick={props.onBack}
            aria-label={gt("Back to the list of environments")}
          >
            <ArrowLeftIcon />
          </Button>
        ) : null}
        <h2 className="min-w-0 truncate text-sm font-semibold">
          {env === null ? gt("Source checkout") : env.name}
        </h2>
        {env !== null ? (
          <>
            <Badge variant={STATUS_BADGES[env.status]}>{resolve(STATUS_LABELS[env.status])}</Badge>
            <Badge variant="outline">{labservantClientName(env)}</Badge>
          </>
        ) : (
          <>
            <Badge variant="outline">
              <T>Base template</T>
            </Badge>
            <Badge variant={view.ready ? "success" : "warning"}>
              {view.ready ? gt("Ready") : gt("Needs update")}
            </Badge>
          </>
        )}
      </div>
      <p className="truncate font-mono text-2xs text-muted-foreground">
        {view.siteUrl ?? view.path}
        {view.git?.branch ? ` · ${view.git.branch}` : ""}
      </p>
      {env === null ? (
        <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
          <LabServantBrowserActions
            target={LABSERVANT_SOURCE_TARGET}
            name={gt("Source checkout")}
            siteUrl={view.siteUrl}
            ready={view.ready}
            browser={props.browser}
            canAct={props.canAct}
            finderAvailable={props.capabilities.finder}
            act={props.act}
            onClientOpenSite={props.onOpenPreview}
            onClientLogin={props.onOpenPreviewLogin}
          />
          <LaunchButton
            size="xs"
            variant="success-outline"
            state={labservantActionState("updateSource", context)}
            onClick={() => props.act({ _tag: "source.update" })}
          >
            <DownloadIcon />
            <T>Update source</T>
          </LaunchButton>
        </div>
      ) : env.status === "ready" ? (
        <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
          <LabServantBrowserActions
            target={env.id}
            name={env.name}
            siteUrl={view.siteUrl}
            ready={view.ready}
            browser={props.browser}
            canAct={props.canAct}
            finderAvailable={props.capabilities.finder}
            act={props.act}
            onClientOpenSite={props.onOpenPreview}
            onClientLogin={props.onOpenPreviewLogin}
          />
          {props.devRunning ? (
            <>
              <LaunchButton
                size="xs"
                variant="destructive-outline"
                state={labservantActionState("devStop", context)}
                onClick={() => props.act({ _tag: "dev", environmentId: env.id, op: "stop" })}
              >
                <SquareIcon />
                <T>Stop dev</T>
              </LaunchButton>
              <LaunchButton
                size="xs"
                variant="outline"
                state={labservantActionState("devRestart", context)}
                onClick={() => {
                  props.act({ _tag: "dev", environmentId: env.id, op: "restart" });
                  props.onDevOutputOpenChange(true);
                }}
              >
                <RotateCwIcon />
                <T context="verb, button, restart dev stack">Restart</T>
              </LaunchButton>
            </>
          ) : (
            <LaunchButton
              size="xs"
              variant="success-outline"
              state={labservantActionState("devStart", context)}
              onClick={() => {
                props.act({ _tag: "dev", environmentId: env.id, op: "start" });
                props.onDevOutputOpenChange(true);
              }}
            >
              <PlayIcon />
              <T>Start dev</T>
            </LaunchButton>
          )}
        </div>
      ) : null}
      <div className="flex flex-wrap items-center gap-1">
        <span className="me-0.5 text-2xs text-muted-foreground">
          <T context="prefix before tool buttons such as Editor, Finder, Terminal">Open in</T>
        </span>
        <LaunchButton
          size="xs"
          variant="ghost-muted"
          state={labservantActionState("openEditor", context)}
          onClick={props.onOpenEditor}
        >
          <CodeIcon />
          <T context="button, open checkout in code editor">Editor</T>
        </LaunchButton>
        {env !== null ? (
          <LaunchButton
            size="xs"
            variant="ghost-muted"
            state={labservantActionState("tablePlus", context)}
            onClick={() => props.act({ _tag: "openOnHost", target: view.target, app: "tableplus" })}
          >
            <DatabaseIcon />
            TablePlus
          </LaunchButton>
        ) : null}
        <LaunchButton
          size="xs"
          variant="ghost-muted"
          state={labservantActionState("finder", context)}
          onClick={() => props.act({ _tag: "openOnHost", target: view.target, app: "finder" })}
        >
          <FolderOpenIcon />
          Finder
        </LaunchButton>
        {props.canOpenTerminal ? (
          <LaunchButton
            size="xs"
            variant="ghost-muted"
            state={labservantActionState("openTerminal", context)}
            onClick={props.onOpenTerminal}
          >
            <TerminalSquareIcon />
            <T context="button, open terminal in checkout">Terminal</T>
          </LaunchButton>
        ) : null}
        {props.canOpenPreview ? (
          <>
            {view.siteUrl !== null ? (
              <LaunchButton
                size="xs"
                variant="ghost-muted"
                state={labservantActionState("openSite", context)}
                onClick={props.onOpenPreview}
              >
                <PanelRightOpenIcon />
                <T context="button, open site in built-in browser preview">Preview</T>
              </LaunchButton>
            ) : null}
            <LaunchButton
              size="xs"
              variant="ghost-muted"
              state={labservantActionState("loginLink", context)}
              onClick={props.onOpenPreviewLogin}
            >
              <KeyRoundIcon />
              <T context="button, open signed login link in built-in browser preview">
                Preview login
              </T>
            </LaunchButton>
          </>
        ) : null}
      </div>
      {env === null && !view.ready ? (
        <p className="text-2xs text-warning-foreground">
          <T>The source checkout didn't finish updating. Run Update source above.</T>
        </p>
      ) : null}
      {env?.status === "failed" ? (
        <div className="flex flex-col items-start gap-1.5">
          <p className="text-xs text-destructive-foreground">
            {env.recovery?.reason ?? gt("The last job failed. Its error is below.")}
          </p>
          {env.recovery?.action === "resume" ? (
            <Button
              size="sm"
              variant="outline"
              disabled={!props.canAct || job !== null}
              onClick={() => props.act({ _tag: "environment.resume", environmentId: env.id })}
            >
              <T>Resume setup</T>
            </Button>
          ) : null}
        </div>
      ) : null}
      {job !== null ? (
        <div className="flex flex-col gap-1 rounded-md bg-muted/40 px-2.5 py-2">
          <div className="flex items-center gap-2">
            <span className="min-w-0 flex-1 truncate text-xs font-medium">{job.title}</span>
            {job.cancellable || job.interruptible ? (
              <Button
                size="xs"
                variant="ghost"
                disabled={!props.canAct}
                onClick={() => props.act({ _tag: "job.stop", jobId: job.id })}
              >
                <T context="verb, button, stop a running job">Stop</T>
              </Button>
            ) : null}
          </div>
          {job.currentStep !== undefined ? (
            <>
              <span className="truncate text-2xs text-muted-foreground">
                {gt("Step {step} of {count}: {message}", {
                  step: job.currentStep.index + 1,
                  count: Math.max(job.stepCount, job.currentStep.index + 1),
                  message: job.currentStep.message,
                })}
              </span>
              {job.currentStep.detail !== undefined ? (
                <span className="truncate text-2xs text-muted-foreground">
                  {job.currentStep.detail}
                </span>
              ) : null}
              <Button
                size="xs"
                variant="ghost"
                className="self-start"
                aria-expanded={jobOutputOpen}
                onClick={() => setJobOutputOpen((open) => !open)}
              >
                {jobOutputOpen ? gt("Hide output") : gt("Show output")}
              </Button>
              {jobOutputOpen ? (
                <LabServantOutput
                  environmentId={props.environmentId}
                  target={{ _tag: "job", jobId: job.id, step: job.currentStep.index }}
                />
              ) : null}
            </>
          ) : (
            <span className="text-2xs text-muted-foreground">
              {job.status === "queued" ? gt("Queued") : gt("Starting…")}
            </span>
          )}
        </div>
      ) : null}
      {failedJob !== null ? (
        <div className="flex flex-col gap-0.5 rounded-md bg-destructive/8 px-2.5 py-2">
          <span className="truncate text-xs font-medium">
            {failedJob.title}
            {failedJob.finishedAt !== undefined ? (
              <span className="font-normal text-muted-foreground">
                {" · "}
                <RelativeTime timestamp={failedJob.finishedAt} />
              </span>
            ) : null}
          </span>
          <span className="break-words text-2xs text-destructive-foreground">
            {failedJob.error ?? failedJob.summary ?? gt("This job failed.")}
          </span>
        </div>
      ) : null}
      {env !== null && (devActive || props.devOutputOpen) ? (
        <div className="flex flex-col gap-1">
          <div className="flex items-center gap-2">
            <span className="min-w-0 flex-1 truncate text-2xs text-muted-foreground">
              {env.dev === undefined
                ? gt("Dev stack")
                : env.dev.externalProcesses > 0
                  ? gt(
                      "Dev stack {status} · {count, plural, one {# outside process} other {# outside processes}}",
                      {
                        status: resolve(DEV_STATUS_LABELS[env.dev.status]),
                        count: env.dev.externalProcesses,
                      },
                    )
                  : gt("Dev stack {status}", {
                      status: resolve(DEV_STATUS_LABELS[env.dev.status]),
                    })}
            </span>
            <Button
              size="xs"
              variant="ghost"
              aria-expanded={props.devOutputOpen}
              onClick={() => props.onDevOutputOpenChange(!props.devOutputOpen)}
            >
              {props.devOutputOpen ? gt("Hide output") : gt("Show output")}
            </Button>
          </div>
          {props.devOutputOpen ? (
            <LabServantOutput
              environmentId={props.environmentId}
              target={{ _tag: "dev", environmentId: env.id }}
            />
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
