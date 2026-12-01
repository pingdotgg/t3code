import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type LabServantAction,
  type LabServantBrowser,
  type LabServantDevStatus,
  type LabServantEnabledSnapshot,
  type LabServantEnvironmentStatus,
} from "@t3tools/contracts";
import { msg, T, useGT, useMessages } from "gt-react";
import { ExternalLinkIcon, LogInIcon, SquareCodeIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import { openUrlInPreview } from "../../../browser/openFileInPreview";
import { m } from "../../../i18n/messages";
import { readLocalApi } from "../../../localApi";
import { previewEnvironment } from "../../../state/preview";
import { useServerConfigs } from "../../../state/entities";
import { serverEnvironment } from "../../../state/server";
import { useEnvironmentScope } from "../../../state/session";
import { useAtomCommand } from "../../../state/use-atom-command";
import { useOpenInPreferredEditor } from "../../../editorPreferences";
import { RelativeTime } from "../../RelativeTime";
import { Badge } from "../../ui/badge";
import { Button, type ButtonSize, type ButtonVariant } from "../../ui/button";
import { SharedTooltipTrigger } from "../../ui/shared-tooltip";
import { toastManager } from "../../ui/toast";
import { LABSERVANT_BROWSER_NAMES } from "../labservantBrowser";
import { useLabServantSnapshot } from "../labservantState";
import { LabServantActionsMenu } from "./LabServantActionsMenu";
import { type LabServantDialog, LabServantDialogs } from "./LabServantDialogs";
import {
  LABSERVANT_DISABLED_REASONS,
  type ItemState,
  labservantActionState,
  labservantClientName,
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
import { useLabServantThread } from "./labservantThreadContext";
import { useLabServantAct } from "./useLabServantCommands";

export interface LabServantEnvironmentSectionsProps {
  readonly environmentId: EnvironmentId;
  /** An environment record id, or `"source"`. */
  readonly target: string;
  readonly tab?: LabServantTab;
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

const SECTION_LABELS: Record<Exclude<LabServantSection, "status">, string> = {
  health: msg("Health"),
  git: msg("Git"),
  logs: msg("Logs"),
  settings: msg("Settings"),
};

/** Status, Health, Git, Logs and actions for one LabServant target. */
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

  const context: LabServantMenuContext = {
    view,
    capabilities: snapshot.capabilities,
    canAct,
    canOpenEditor: canOperateEditor && availableEditors.length > 0,
  };
  const fire = (action: LabServantAction) => void act(action);
  const launchState: ItemState = !canAct
    ? "permission"
    : snapshot.capabilities.finder
      ? null
      : "unavailable";

  const openUrl = async (url: string) => {
    if (thread !== null) {
      const result = await openUrlInPreview({ threadRef: thread.threadRef, url, openPreview });
      if (result._tag === "Success") return;
    }
    // A browser that failed to open falls back to the system one.
    await readLocalApi()?.shell.openExternal(url);
  };
  const handlers = {
    act: fire,
    openDialog: setDialog,
    openSite: () => {
      const url = view.environment?.siteUrl;
      if (url) void openUrl(url);
    },
    openLoginLink: async () => {
      if (view.environment === null) return;
      const result = await act({ _tag: "loginLink", environmentId: view.environment.id });
      if (result?._tag === "url") void openUrl(result.url);
    },
    openEditor: async () => {
      const result = await openInEditor(view.path);
      if (result._tag === "Success") return;
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt("Couldn't open the editor"),
        description: thrownErrorMessage(error, m) ?? undefined,
      });
    },
    openTerminal: () => thread?.openTerminal?.(),
    showDevOutput: () => setDevOutputOpen(true),
  };
  const onHealthFix = async (fix: LabServantHealthFix) => {
    const environment = view.environment;
    switch (fix) {
      case "migrate":
        fire({ _tag: "environment.routine", target: view.target, routine: "migrate" });
        return;
      case "viewLogs":
        props.onViewLogs?.();
        return;
      case "startDev":
        if (environment === null) return;
        fire({ _tag: "dev", environmentId: environment.id, op: "start" });
        setDevOutputOpen(true);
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

  const sections = labservantSections(view, props.tab);
  const renderSection = (section: Exclude<LabServantSection, "status">) => {
    switch (section) {
      case "health":
        return (
          <LabServantHealthSection
            environmentId={environmentId}
            context={context}
            devRunning={
              view.environment?.dev !== undefined &&
              view.environment.dev.status !== "stopped" &&
              view.environment.dev.status !== "failed"
            }
            canViewLogs={props.onViewLogs !== undefined}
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
            canAct={canAct}
            act={act}
          />
        );
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-col overflow-y-auto overscroll-contain p-1.5">
      <StatusSection
        environmentId={environmentId}
        view={view}
        canAct={canAct}
        act={fire}
        devOutputOpen={devOutputOpen}
        onDevOutputOpenChange={setDevOutputOpen}
        launchActions={
          view.environment?.status === "ready" ? (
            <LaunchActions
              environment={view.environment}
              browser={props.browser}
              state={launchState}
              editorState={labservantActionState("openEditor", context)}
              openEditor={handlers.openEditor}
              act={fire}
            />
          ) : null
        }
        menu={
          <LabServantActionsMenu
            context={context}
            canOpenTerminal={thread?.openTerminal != null}
            tasks={snapshot.tasks}
            handlers={handlers}
          />
        }
      />
      {sections
        .filter((section) => section !== "status")
        .map((section) => (
          <section key={section} aria-label={resolve(SECTION_LABELS[section])} className="mt-2">
            {renderSection(section)}
          </section>
        ))}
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

function StatusSection(props: {
  readonly environmentId: EnvironmentId;
  readonly view: LabServantTargetView;
  readonly canAct: boolean;
  readonly act: (action: LabServantAction) => void;
  readonly devOutputOpen: boolean;
  readonly onDevOutputOpenChange: (open: boolean) => void;
  readonly menu: ReactNode;
  readonly launchActions: ReactNode;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const { view } = props;
  const env = view.environment;
  const [jobOutputOpen, setJobOutputOpen] = useState(false);
  const job = view.activeJob;
  // The newest finished job's failure stays visible until another job starts.
  const failedJob = job === null && view.lastJob?.status === "failed" ? view.lastJob : null;
  const devActive = env?.dev !== undefined && env.dev.status !== "stopped";
  return (
    <section aria-label={gt("Status")} className="flex flex-col gap-1.5 px-2 pt-1 pb-2">
      <div className="flex items-center gap-2">
        <h2 className="min-w-0 truncate text-sm font-medium">
          {env === null ? gt("Source checkout") : env.name}
        </h2>
        {env !== null ? (
          <>
            <Badge variant={STATUS_BADGES[env.status]}>{resolve(STATUS_LABELS[env.status])}</Badge>
            <Badge variant="outline">{labservantClientName(env)}</Badge>
          </>
        ) : (
          <Badge variant={view.ready ? "success" : "warning"}>
            {view.ready ? gt("Ready") : gt("Needs update")}
          </Badge>
        )}
        <span className="flex-1" />
        {props.menu}
      </div>
      <p className="truncate text-2xs text-muted-foreground">
        {env?.siteUrl ?? view.path}
        {view.git?.branch ? ` · ${view.git.branch}` : ""}
      </p>
      {props.launchActions}
      {env === null && !view.ready ? (
        <p className="text-2xs text-warning-foreground">
          <T>The source checkout didn't finish updating. Run Update source from the menu.</T>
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
        <div className="flex flex-col gap-1 rounded-md bg-muted/40 px-2 py-1.5">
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
        <div className="flex flex-col gap-0.5 rounded-md bg-destructive/8 px-2 py-1.5">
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

function LaunchActions(props: {
  readonly environment: NonNullable<LabServantTargetView["environment"]>;
  readonly browser: LabServantBrowser;
  readonly state: ItemState;
  readonly editorState: ItemState;
  readonly openEditor: () => void;
  readonly act: (action: LabServantAction) => void;
}) {
  const gt = useGT();
  const { environment, browser } = props;
  const open = (login: boolean) =>
    props.act({ _tag: "openInBrowser", environmentId: environment.id, login });

  return (
    <div className="flex flex-wrap gap-1.5 pt-1">
      {environment.siteUrl ? (
        <LaunchButton size="xs" state={props.state} onClick={() => open(false)}>
          <ExternalLinkIcon />
          {browser === "default"
            ? gt("Open site")
            : gt("Open in {browser}", { browser: LABSERVANT_BROWSER_NAMES[browser] })}
        </LaunchButton>
      ) : null}
      <LaunchButton size="xs" variant="outline" state={props.state} onClick={() => open(true)}>
        <LogInIcon />
        {gt("Log in")}
      </LaunchButton>
      <LaunchButton
        size="icon-xs"
        variant="outline"
        state={props.editorState}
        label={gt("Open in editor")}
        onClick={props.openEditor}
      >
        <SquareCodeIcon />
      </LaunchButton>
    </div>
  );
}

function LaunchButton(props: {
  readonly size: ButtonSize;
  readonly variant?: ButtonVariant;
  readonly state: ItemState;
  readonly label?: string;
  readonly onClick: () => void;
  readonly children: ReactNode;
}) {
  const resolve = useMessages();
  const button = (
    <Button
      size={props.size}
      variant={props.variant ?? "default"}
      aria-label={props.label}
      aria-disabled={props.state === null ? undefined : true}
      onClick={props.state === null ? props.onClick : undefined}
    >
      {props.children}
    </Button>
  );
  const tooltip =
    props.state === null ? props.label : resolve(LABSERVANT_DISABLED_REASONS[props.state]);
  return tooltip === undefined ? button : <SharedTooltipTrigger render={button} label={tooltip} />;
}
