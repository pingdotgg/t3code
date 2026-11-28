import type {
  EnvironmentId,
  InferenceServerConfig,
  InferenceServerId,
  InferenceServerModel,
  InferenceServerSnapshot,
  InferenceServerStatus,
} from "@t3tools/contracts";
import { INFERENCE_SERVER_STATUS_LABELS } from "@t3tools/client-runtime/state/provider-instance-display";
import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import { resolveServerBackgroundActivitySettings } from "@t3tools/shared/backgroundActivitySettings";
import * as Duration from "effect/Duration";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import { PlusIcon, SearchIcon } from "lucide-react";
import { useState, useSyncExternalStore } from "react";

import {
  useClientSettings,
  useEnvironmentSettings,
  useUpdateEnvironmentSettings,
} from "../../hooks/useSettings";
import { useNowMinute } from "../../hooks/useNowMinute";
import { useEnvironments, type EnvironmentPresentation } from "../../state/environments";
import { inferenceUsageAtom } from "../../state/inference";
import { activeGpuLeaseJobAtom } from "../../state/training";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentSessionState } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatShortTimestamp } from "../../timestampFormat";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "../ui/alert";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { RefreshIcon } from "../ui/refresh-icon";
import { Switch } from "../ui/switch";
import { InferenceServerDialog } from "./InferenceServerDialog";
import { FindInferenceServerDialog } from "./FindInferenceServerDialog";
import { knownServerModelIds } from "./localModelSetup.logic";
import { UseLocalModelDialog } from "./UseLocalModelDialog";
import {
  describeInferenceModelContext,
  describeInferencePromptCache,
  describeInferenceServerFallback,
  describeInferenceServerLoad,
  describeInferenceServerProbeFreshness,
  inferenceServerDetails,
  inferenceServerDisplayName,
  inferenceServerRequestHealth,
  presentInferenceServers,
  type InferenceServers,
} from "@t3tools/client-runtime/state/inference-presentation";
import {
  EMPTY_INFERENCE_SERVER_DRAFT,
  inferenceServerOffers,
  inferenceServerOriginHost,
  inferenceServerRemovalPatch,
  type InferenceServerDraft,
  type InferenceServerOffer,
} from "./InferenceSettings.logic";
import {
  classifyProviderEnvironmentAccess,
  resolveRemoteOperateAccess,
} from "./ProviderSettingsPanel.logic";
import { useSettingsScope } from "./SettingsScopeContext";
import { useSearchableSetting } from "./settingsSearch";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";

const EMPTY_STATE = msg(
  "Register the model servers on this machine or your network (Ollama, LM Studio, llama.cpp, MLX, vLLM, SGLang, TensorFold). localhost means the machine running this environment.",
);

const STATUS_BADGE_VARIANTS = {
  checking: "outline",
  ready: "success",
  unreachable: "warning",
  error: "error",
} as const satisfies Record<InferenceServerStatus, string>;

const NO_SNAPSHOTS: ReadonlyArray<InferenceServerSnapshot> = [];
const USAGE_WINDOW = "24h";

export function InferenceSettingsPanel({
  openLocalSetup = false,
  repairServerId,
  onLinkHandled,
}: {
  /** Opens "Use a local model", as links from elsewhere ask. */
  readonly openLocalSetup?: boolean;
  /** Opens "Find" for this server, as the composer's outage notice asks. */
  readonly repairServerId?: string | undefined;
  /** Clears the link's request once its dialog closes, so the same link works again. */
  readonly onLinkHandled?: () => void;
}) {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const { scope, environment } = useSettingsScope();
  // Servers without inference support (such as upstream's release) omit the snapshot field.
  const lacksInference =
    environment?.serverConfig != null && environment.serverConfig.inferenceServers === undefined;
  return (
    <SettingsPageContainer>
      {environment?.connection.phase === "connected" && lacksInference ? (
        <SettingsSection {...searchableSetting("inference-servers")}>
          <SettingsRow
            title={gt("{label} runs a mncode server without inference servers.", {
              label: environment.label,
            })}
            description={
              environment.entry.target._tag === "SshConnectionTarget"
                ? gt(
                    "Restart this app to install its own server there. It updates SSH machines each time it connects.",
                  )
                : gt("Install this app's server on that machine to use model servers there.")
            }
          />
        </SettingsSection>
      ) : environment?.connection.phase === "connected" ? (
        <EnvironmentInferenceServers
          key={environment.environmentId}
          environment={environment}
          projectScoped={scope.kind === "project" || scope.kind === "checkout"}
          openLocalSetup={openLocalSetup}
          repairServerId={repairServerId}
          onLinkHandled={onLinkHandled}
        />
      ) : (
        <SettingsSection {...searchableSetting("inference-servers")}>
          <SettingsRow
            title={gt("No environment connected.")}
            description={gt("Connect an environment to register the model servers it can reach.")}
          />
        </SettingsSection>
      )}
    </SettingsPageContainer>
  );
}

function EnvironmentInferenceServers({
  environment,
  projectScoped,
  openLocalSetup,
  repairServerId,
  onLinkHandled,
}: {
  readonly environment: EnvironmentPresentation;
  readonly projectScoped: boolean;
  readonly openLocalSetup: boolean;
  readonly repairServerId: string | undefined;
  readonly onLinkHandled: (() => void) | undefined;
}) {
  const gt = useGT();
  const messages = useMessages();
  const searchableSetting = useSearchableSetting();
  const environmentId = environment.environmentId;
  const sessionState = useEnvironmentSessionState(environmentId);
  // The server requires the provider-management grant for inference servers.
  const access = classifyProviderEnvironmentAccess({
    connectionPhase: environment.connection.phase,
    hasServerConfig: environment.serverConfig !== null,
    operateAccess: resolveRemoteOperateAccess({
      session: sessionState.data,
      isPending: sessionState.isPending,
      hasError: sessionState.hasError,
    }),
  });
  const readOnly = access.kind !== "editable" || projectScoped;
  const servers = useEnvironmentSettings(environmentId, (settings) => settings.inferenceServers);
  const activeGpuLeaseJob = useAtomValue(activeGpuLeaseJobAtom(environmentId));
  const snapshots =
    useAtomValue(serverEnvironment.inferenceServersValueAtom(environmentId)) ?? NO_SNAPSHOTS;
  const probeIntervalMs = useEnvironmentSettings(environmentId, (settings) =>
    Duration.toMillis(
      resolveServerBackgroundActivitySettings(settings).providerHealthRefreshInterval,
    ),
  );
  const canReadUsage = useAtomValue(
    serverEnvironment.getInferenceUsage.permissionAtom(environmentId),
  );
  const refreshUsage = useAtomRefresh(inferenceUsageAtom({ environmentId, window: USAGE_WINDOW }));
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const canRefresh = useAtomValue(
    serverEnvironment.refreshInferenceServers.permissionAtom(environmentId),
  );
  const refresh = useAtomCommand(serverEnvironment.refreshInferenceServers, {
    label: "refresh inference servers",
  });
  const [refreshing, setRefreshing] = useState(false);
  const canDiscover = useAtomValue(
    serverEnvironment.discoverInferenceServers.permissionAtom(environmentId),
  );
  const [localSetupRequested, setLocalSetupRequested] = useState(false);
  const localSetupOpen = localSetupRequested || openLocalSetup;
  const closeLocalSetup = () => {
    setLocalSetupRequested(false);
    if (openLocalSetup) onLinkHandled?.();
  };
  const [findingRequested, setFinding] = useState<InferenceServerId | null>(null);
  const finding = findingRequested ?? (repairServerId as InferenceServerId | undefined) ?? null;
  const closeFinding = () => {
    setFinding(null);
    if (repairServerId !== undefined) onLinkHandled?.();
  };
  const selections = useEnvironmentSettings(environmentId, (settings) => [
    settings.defaultModelSelection,
    settings.textGenerationModelSelection,
  ]);
  const [dialog, setDialog] = useState<
    | null
    | {
        readonly mode: "add";
        readonly draft?: InferenceServerDraft;
        readonly note?: string;
      }
    | { readonly mode: "edit"; readonly id: InferenceServerId }
  >(null);
  const { environments } = useEnvironments();
  const otherMachines = environments.filter(
    (other) =>
      other.environmentId !== environmentId &&
      other.connection.phase === "connected" &&
      other.serverConfig?.inferenceServers !== undefined,
  );
  const entries = presentInferenceServers(servers);
  const editingConfig = dialog?.mode === "edit" ? (servers?.[dialog.id] ?? undefined) : undefined;
  const editing =
    dialog?.mode === "edit" && editingConfig !== undefined
      ? { id: dialog.id, config: editingConfig }
      : undefined;

  const refreshAll = async () => {
    setRefreshing(true);
    await refresh({ environmentId, input: {} });
    if (canReadUsage) refreshUsage();
    setRefreshing(false);
  };

  return (
    <>
      {activeGpuLeaseJob !== null ? (
        <Alert variant="warning">
          <AlertTitle>
            <T>Local inference is paused while fine-tuning is running</T>
          </AlertTitle>
          <AlertDescription>
            <T>
              An active MLX training job holds the local GPU. Interactive requests will resume
              automatically when the job finishes or is cancelled.
            </T>
          </AlertDescription>
          <AlertAction>
            <Button size="xs" variant="outline" render={<Link to="/settings/training" />}>
              <T>Open training</T>
            </Button>
          </AlertAction>
        </Alert>
      ) : null}
      <SettingsSection
        {...searchableSetting("inference-servers")}
        headerAction={
          <div className="flex items-center gap-1">
            {entries.length > 0 ? (
              <Button
                size="xs"
                variant="ghost-muted"
                disabled={refreshing || !canRefresh}
                aria-busy={refreshing}
                onClick={() => void refreshAll()}
              >
                <RefreshIcon refreshing={refreshing} />
                {refreshing ? gt("Checking") : gt("Refresh")}
              </Button>
            ) : null}
            {!readOnly && canDiscover ? (
              <Button size="xs" variant="outline" onClick={() => setLocalSetupRequested(true)}>
                <SearchIcon className="size-3" aria-hidden />
                <T>Find servers</T>
              </Button>
            ) : null}
            {!readOnly ? (
              <Button size="xs" variant="outline" onClick={() => setDialog({ mode: "add" })}>
                <PlusIcon className="size-3" aria-hidden />
                <T>Add server</T>
              </Button>
            ) : null}
          </div>
        }
      >
        {projectScoped ? (
          <p className="px-4 pt-3 text-xs text-muted-foreground">
            <T>Environment-wide setting. Select an environment to change it.</T>
          </p>
        ) : null}
        {entries.length === 0 ? (
          <SettingsRow
            title={gt("No model servers yet.")}
            description={messages(EMPTY_STATE)}
            control={
              !readOnly && canDiscover ? (
                <Button size="sm" onClick={() => setLocalSetupRequested(true)}>
                  <T>Find local models</T>
                </Button>
              ) : null
            }
          />
        ) : (
          entries.map(([id, config]) => (
            <InferenceServerRow
              key={id}
              id={id}
              environmentId={environmentId}
              config={config}
              probeIntervalMs={probeIntervalMs}
              canReadUsage={canReadUsage}
              fallback={describeInferenceServerFallback(config, servers)}
              snapshot={snapshots.find((candidate) => candidate.id === id)}
              readOnly={readOnly}
              onEdit={() => setDialog({ mode: "edit", id })}
              onCheckAgain={() => void refresh({ environmentId, input: { id } })}
              onFind={canDiscover ? () => setFinding(id) : undefined}
              onEnabledChange={(enabled) =>
                updateSettings({ inferenceServers: { [id]: { ...config, enabled } } })
              }
              onRemove={() =>
                updateSettings({ inferenceServers: inferenceServerRemovalPatch(servers, id) })
              }
            />
          ))
        )}
        {readOnly
          ? null
          : otherMachines.map((origin) => (
              <InferenceServerOffersFrom
                key={origin.environmentId}
                origin={origin}
                current={servers}
                targetLabel={environment.label}
                onAdd={(offer) =>
                  setDialog({
                    mode: "add",
                    draft: {
                      ...EMPTY_INFERENCE_SERVER_DRAFT,
                      name: offer.name,
                      baseUrl: offer.baseUrl,
                    },
                    note: offer.needsKey
                      ? gt("Copied from {label}; enter its API key again.", { label: origin.label })
                      : gt("Copied from {label}.", { label: origin.label }),
                  })
                }
              />
            ))}
      </SettingsSection>
      {finding !== null && !readOnly && servers?.[finding] ? (
        <FindInferenceServerDialog
          environmentId={environmentId}
          id={finding}
          name={inferenceServerDisplayName(finding, servers[finding])}
          config={servers[finding]}
          knownModelIds={knownServerModelIds(
            finding,
            snapshots.find((snapshot) => snapshot.id === finding)?.models ?? [],
            selections,
          )}
          onChangeAddress={() => {
            closeFinding();
            setDialog({ mode: "edit", id: finding });
          }}
          onClose={closeFinding}
        />
      ) : null}
      {localSetupOpen && !readOnly ? (
        <UseLocalModelDialog
          environmentId={environmentId}
          machineLabel={environment.label}
          onClose={closeLocalSetup}
        />
      ) : null}
      {dialog !== null && !readOnly && (dialog.mode === "add" || editing !== undefined) ? (
        <InferenceServerDialog
          onClose={() => setDialog(null)}
          environmentId={environmentId}
          environmentLabel={environment.label}
          existingIds={new Set(Object.keys(servers))}
          fallbackOptions={entries
            .filter(([id]) => dialog.mode === "add" || id !== dialog.id)
            .map(([id, config]) => ({ id, name: inferenceServerDisplayName(id, config) }))}
          {...(editing === undefined ? {} : { existing: editing })}
          {...(dialog.mode === "add" && dialog.draft !== undefined
            ? { initialDraft: dialog.draft }
            : {})}
          {...(dialog.mode === "add" && dialog.note !== undefined ? { note: dialog.note } : {})}
        />
      ) : null}
    </>
  );
}

/** Servers registered on another connected machine that this one lacks, each one click to add. */
function InferenceServerOffersFrom({
  origin,
  current,
  targetLabel,
  onAdd,
}: {
  readonly origin: EnvironmentPresentation;
  readonly current: InferenceServers | undefined;
  readonly targetLabel: string;
  readonly onAdd: (offer: InferenceServerOffer) => void;
}) {
  const gt = useGT();
  const originServers = useEnvironmentSettings(
    origin.environmentId,
    (settings) => settings.inferenceServers,
  );
  const offers = inferenceServerOffers(current, {
    servers: originServers,
    host: inferenceServerOriginHost(origin.label, origin.serverConfig?.directEndpoints),
  });
  return offers.map((offer) => (
    <SettingsRow
      key={offer.id}
      title={gt("{name} on {label}", { name: offer.name, label: origin.label })}
      description={gt("Use it from {targetLabel} at {baseUrl}.", {
        targetLabel,
        baseUrl: offer.baseUrl,
      })}
      control={
        <Button size="xs" variant="outline" onClick={() => onAdd(offer)}>
          <PlusIcon className="size-3" aria-hidden />
          <T>Add here</T>
        </Button>
      }
    />
  ));
}

function InferenceServerRow({
  id,
  environmentId,
  config,
  probeIntervalMs,
  canReadUsage,
  fallback,
  snapshot,
  readOnly,
  onEdit,
  onCheckAgain,
  onFind,
  onEnabledChange,
  onRemove,
}: {
  readonly id: InferenceServerId;
  readonly environmentId: EnvironmentId;
  readonly config: InferenceServerConfig;
  readonly probeIntervalMs: number;
  readonly canReadUsage: boolean;
  readonly fallback: string | null;
  readonly snapshot: InferenceServerSnapshot | undefined;
  readonly readOnly: boolean;
  readonly onEdit: () => void;
  readonly onCheckAgain: () => void;
  readonly onFind: (() => void) | undefined;
  readonly onEnabledChange: (enabled: boolean) => void;
  readonly onRemove: () => void;
}) {
  const gt = useGT();
  const name = inferenceServerDisplayName(id, config);
  const current = config.enabled && snapshot?.enabled ? snapshot : undefined;
  const down = current?.status === "unreachable" || current?.status === "error";
  const load = current ? describeInferenceServerLoad(current) : null;
  const promptCache = current ? describeInferencePromptCache(current) : null;
  const details = inferenceServerDetails(config, current, fallback);
  return (
    <SettingsRow
      title={
        <span className="flex min-w-0 items-center gap-2">
          <span className="min-w-0 wrap-anywhere">{name}</span>
          {!config.enabled ? (
            <Badge variant="outline" size="sm">
              <T>Disabled</T>
            </Badge>
          ) : current ? (
            <Badge variant={STATUS_BADGE_VARIANTS[current.status]} size="sm">
              {INFERENCE_SERVER_STATUS_LABELS[current.status]}
            </Badge>
          ) : null}
        </span>
      }
      description={<span className="break-all">{details.join(" · ")}</span>}
      status={
        config.enabled ? (
          current ? (
            <div className="grid gap-1">
              {current.message ? <p className="wrap-anywhere">{current.message}</p> : null}
              {down && !readOnly ? (
                <div className="flex flex-wrap gap-1.5 pt-1">
                  <Button size="xs" variant="outline" onClick={onCheckAgain}>
                    <T>Check again</T>
                  </Button>
                  {onFind ? (
                    <Button size="xs" variant="outline" onClick={onFind}>
                      <SearchIcon className="size-3" aria-hidden />
                      <T>Find server</T>
                    </Button>
                  ) : null}
                  <Button size="xs" variant="outline" onClick={onEdit}>
                    <T>Change address</T>
                  </Button>
                </div>
              ) : null}
              {current.checkedAt ? (
                <InferenceServerProbeFreshness
                  checkedAt={current.checkedAt}
                  probeIntervalMs={probeIntervalMs}
                />
              ) : null}
              {canReadUsage ? (
                <InferenceServerRequestHealth environmentId={environmentId} serverId={id} />
              ) : null}
              {load ? <p>{load}</p> : null}
              {promptCache ? <p>{promptCache.summary}</p> : null}
              {promptCache?.warning ? (
                <p className="text-warning">
                  {promptCache.warning} {promptCache.advice}
                </p>
              ) : promptCache?.advice ? (
                <p>{promptCache.advice}</p>
              ) : null}
              {current.models.length > 0 ? (
                <ul className="grid gap-0.5">
                  {current.models.map((model) => {
                    const context = describeInferenceModelContext(model);
                    return (
                      <li key={model.id} className="wrap-anywhere">
                        <span className="font-mono text-foreground">{model.id}</span>
                        {context ? ` · ${context}` : null}
                        <InferenceModelImages
                          environmentId={environmentId}
                          serverId={id}
                          model={model}
                          canCheck={!readOnly && current.status === "ready"}
                        />
                      </li>
                    );
                  })}
                </ul>
              ) : current.status === "ready" ? (
                <p>
                  <T>No models reported.</T>
                </p>
              ) : null}
            </div>
          ) : (
            gt("Not checked yet.")
          )
        ) : null
      }
      control={
        !readOnly ? (
          <div className="flex items-center gap-1">
            <Switch
              checked={config.enabled}
              onCheckedChange={(checked) => onEnabledChange(Boolean(checked))}
              aria-label={gt("Use {name}", { name })}
            />
            <Button size="xs" variant="ghost" onClick={onEdit}>
              <T>Edit</T>
            </Button>
            <RemoveInferenceServerButton label={name} onConfirm={onRemove} />
          </div>
        ) : null
      }
    />
  );
}

// A server can swap the weights behind a model id, so a day-old check is offered again.
const IMAGE_CHECK_STALE_MS = 24 * 60 * 60_000;

/** Whether a model reads images, and a way to check by sending it test images. */
function InferenceModelImages({
  environmentId,
  serverId,
  model,
  canCheck,
}: {
  readonly environmentId: EnvironmentId;
  readonly serverId: InferenceServerId;
  readonly model: InferenceServerModel;
  readonly canCheck: boolean;
}) {
  const gt = useGT();
  const check = useAtomCommand(serverEnvironment.checkInferenceModelImages, {
    label: "check images",
  });
  const [checking, setChecking] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const nowMinute = useNowMinute();
  const image = model.capabilities?.image;
  const stale =
    image?.checkedAt !== undefined &&
    Date.parse(`${nowMinute}Z`) - Date.parse(image.checkedAt) > IMAGE_CHECK_STALE_MS;
  const runCheck = async () => {
    setChecking(true);
    setNote(null);
    const result = await check({ environmentId, input: { serverId, model: model.id } });
    setChecking(false);
    // A verdict arrives with the server's next snapshot; only an inconclusive check needs words.
    if (result._tag === "Success" && result.value.outcome === "unknown") {
      setNote(result.value.detail);
    }
  };
  return (
    <>
      {image ? ` · ${image.supported ? gt("Reads images") : gt("Text only")}` : null}
      {canCheck && (image === undefined || stale) ? (
        <>
          {" "}
          <Button size="xs" variant="ghost" disabled={checking} onClick={() => void runCheck()}>
            {checking
              ? gt("Checking images")
              : image
                ? gt("Check images again")
                : gt("Check images")}
          </Button>
        </>
      ) : null}
      {note ? <span className="block text-warning">{note}</span> : null}
    </>
  );
}

/** Re-renders only when the label or staleness changes, at most once a minute. */
function InferenceServerProbeFreshness({
  checkedAt,
  probeIntervalMs,
}: {
  readonly checkedAt: string;
  readonly probeIntervalMs: number;
}) {
  const subscribe = (onChange: () => void) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      const delayMs = describeInferenceServerProbeFreshness(
        checkedAt,
        probeIntervalMs,
        Date.now(),
      )?.msUntilChange;
      if (delayMs === undefined || delayMs === null) return;
      timer = setTimeout(() => {
        onChange();
        schedule();
      }, delayMs);
    };
    schedule();
    return () => clearTimeout(timer);
  };
  const read = () => describeInferenceServerProbeFreshness(checkedAt, probeIntervalMs, Date.now());
  const readLabel = () => read()?.label ?? null;
  const readStale = () => read()?.stale ?? false;
  const label = useSyncExternalStore(subscribe, readLabel, readLabel);
  const stale = useSyncExternalStore(subscribe, readStale, readStale);
  if (label === null) return null;
  return stale ? (
    <p className="text-warning">
      <T>
        <Var>{label}</Var>, overdue
      </T>
    </p>
  ) : (
    <p>{label}</p>
  );
}

function InferenceServerRequestHealth({
  environmentId,
  serverId,
}: {
  readonly environmentId: EnvironmentId;
  readonly serverId: InferenceServerId;
}) {
  const gt = useGT();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const summary = AsyncResult.getOrElse(
    useAtomValue(inferenceUsageAtom({ environmentId, window: USAGE_WINDOW })),
    () => null,
  );
  if (summary === null) return null;
  const health = inferenceServerRequestHealth(summary, serverId);
  return (
    <>
      <p>
        <T>
          Reports cached tokens: <Var>{health.reportsCachedTokens ? gt("yes") : gt("unknown")}</Var>
        </T>
      </p>
      {health.recentFailure ? (
        <p>
          <T>
            Last request <Var>{health.recentFailure.status}</Var> at{" "}
            <Var>{formatShortTimestamp(health.recentFailure.at, timestampFormat)}</Var>
          </T>
        </p>
      ) : null}
    </>
  );
}

function RemoveInferenceServerButton({
  label,
  onConfirm,
}: {
  readonly label: string;
  readonly onConfirm: () => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button size="xs" variant="ghost" onClick={() => setOpen(true)}>
        <T>Remove</T>
      </Button>
      <AlertDialog open={open} onOpenChange={setOpen}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              <T>
                Remove <Var>{label}</Var>?
              </T>
            </AlertDialogTitle>
            <AlertDialogDescription>
              <T>
                Its API key is deleted from this environment. Provider instances linked to it show a
                warning until you link them elsewhere, and servers that fall back to it stop doing
                so. The server itself is untouched.
              </T>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>
              <T>Cancel</T>
            </AlertDialogClose>
            <Button
              variant="destructive"
              onClick={() => {
                setOpen(false);
                onConfirm();
              }}
            >
              <T>Remove server</T>
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </>
  );
}
