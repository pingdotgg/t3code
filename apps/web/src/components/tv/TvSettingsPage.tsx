import { useAtomValue } from "@effect/atom-react";
import { connectionStatusText } from "@t3tools/client-runtime/connection";
import { lastServerRoundTripMs } from "@t3tools/client-runtime/clock";
import { nativeLanguageName, SYSTEM_LANGUAGE } from "@t3tools/client-runtime/locales";
import { createEnvironmentRpcCommand } from "@t3tools/client-runtime/state/runtime";
import {
  AuthAccessReadScope,
  AuthAccessWriteScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthStandardClientScopes,
  WS_METHODS,
  type AuthPairingCredentialResult,
  type EnvironmentId,
  type ScheduledTask,
} from "@t3tools/contracts";
import { msg, T, useGT, useMessages } from "gt-react";
import {
  ActivityIcon,
  CalendarClockIcon,
  HeadphonesIcon,
  MonitorIcon,
  ServerIcon,
  Volume2Icon,
} from "lucide-react";
import { useId, useState } from "react";
import { APP_VERSION } from "~/branding";
import { AddEnvironmentDialog } from "~/components/settings/AddEnvironmentDialog";
import { resolveDesktopPairingUrl } from "~/components/settings/pairingUrls";
import { environmentCatalog } from "~/connection/catalog";
import { connectionAtomRuntime } from "~/connection/runtime";
import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { useDelayedStatus } from "~/hooks/useDelayedStatus";
import { updateClientSettings, useClientSettings } from "~/hooks/useSettings";
import { SUPPORTED_LOCALES } from "~/i18n/locales";
import { tickTextContent } from "~/lib/tickTextContent";
import { useVoiceTranscriptionDestination } from "~/speech/useEnvironmentSpeechInput";
import { authEnvironment } from "~/state/auth";
import { useEnvironments, type EnvironmentPresentation } from "~/state/environments";
import { useManagedPolicy } from "~/state/managedPolicy";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { readEnvironmentScope, useEnvironmentScope, usePreparedConnection } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { playNotificationSound, unlockNotificationAudio } from "~/threadNotifications";
import { managedCapabilityDenial } from "@t3tools/client-runtime/contract-labels";
import { TV_FIELD, TV_MUTED, TvButton } from "./TvControls";
import { TvSelect } from "./TvSelect";
import { TvCard, TvEmpty, TvPage, tvExternalUrl } from "./TvPage";
import { TV_CAROUSEL_SECONDS, TV_IDLE_MINUTES, useTvPreferences } from "./tvPreferences";

const CATEGORIES = [
  { id: "hosts", label: msg("Hosts and pairing"), icon: ServerIcon },
  { id: "display", label: msg("TV display and appearance"), icon: MonitorIcon },
  { id: "voice", label: msg("Voice and quick replies"), icon: HeadphonesIcon },
  { id: "tasks", label: msg("Automation and scheduled tasks"), icon: CalendarClockIcon },
  { id: "diagnostics", label: msg("Connection diagnostics and about"), icon: ActivityIcon },
] as const;

const probeEnvironment = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "tv:probe-host",
  tag: WS_METHODS.serverProbe,
});

export function TvSettingsPage() {
  const gt = useGT();
  const m = useMessages();
  const { environments, isReady, networkStatus } = useEnvironments();
  const [{ preferredHost }, setPreferences] = useTvPreferences();
  const [category, setCategory] = useState<(typeof CATEGORIES)[number]["id"]>("hosts");
  const environment =
    environments.find((entry) => entry.environmentId === preferredHost && entry.entry.enabled) ??
    environments.find((entry) => entry.connection.phase === "connected");
  const activeHost = environment?.environmentId;
  const active = CATEGORIES.find((entry) => entry.id === category)!;

  return (
    <TvPage
      path="/tv/settings"
      title={gt("TV settings")}
      description={gt("Manage the living-room screen and its host connections.")}
    >
      <div className="grid min-h-0 flex-1 items-start gap-3 lg:grid-cols-[minmax(15rem,0.75fr)_minmax(0,2fr)] lg:grid-rows-[minmax(0,1fr)]">
        <TvCard className="space-y-3">
          <nav className="grid gap-2" aria-label={gt("TV settings categories")}>
            {CATEGORIES.map(({ id, label, icon: Icon }) => (
              <TvButton
                compact
                className="justify-start text-start"
                key={id}
                aria-pressed={category === id}
                onClick={() => setCategory(id)}
              >
                <Icon className="size-5 shrink-0" aria-hidden="true" />
                {m(label)}
              </TvButton>
            ))}
          </nav>
          <p className={`${TV_MUTED} border-t border-(--silk-soft-edge) pt-3 text-tv-small`}>
            <T>
              Desktop settings stay on the host. Display and quick replies are saved on this TV.
            </T>
          </p>
        </TvCard>
        <TvCard className="flex max-h-full min-h-0 flex-col gap-2.5 overflow-y-auto overscroll-contain [&>*]:shrink-0">
          <h2 className="text-tv-title font-semibold">{m(active.label)}</h2>
          {category === "hosts" ? (
            <TvHostSettings
              environments={environments}
              ready={isReady}
              active={activeHost}
              onSelect={(preferredHost) =>
                setPreferences((previous) => ({ ...previous, preferredHost }))
              }
            />
          ) : null}
          {category === "display" ? <TvDisplaySettings /> : null}
          {category === "voice" ? <TvVoiceSettings /> : null}
          {category === "tasks" ? <TvScheduledTasks environment={environment} /> : null}
          {category === "diagnostics" ? (
            <TvDiagnostics environment={environment} networkStatus={networkStatus} />
          ) : null}
        </TvCard>
      </div>
    </TvPage>
  );
}

function TvHostSettings({
  environments,
  ready,
  active,
  onSelect,
}: {
  environments: readonly EnvironmentPresentation[];
  ready: boolean;
  active: EnvironmentId | undefined;
  onSelect: (id: EnvironmentId) => void;
}) {
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const host = environments.find((entry) => entry.environmentId === active);
  return (
    <>
      {environments.length ? (
        environments.map((environment) => (
          <TvHostRow
            key={environment.environmentId}
            environment={environment}
            active={environment.environmentId === active}
            onSelect={onSelect}
          />
        ))
      ) : (
        <TvEmpty pending={!ready}>
          <T>No hosts have been saved on this TV.</T>
        </TvEmpty>
      )}
      <TvCard className="space-y-2 border-(--silk-selection-edge) bg-(image:--silk-picker-sidebar-bg) p-3">
        <h3 className="text-tv-title font-semibold">
          <T>Pair this TV</T>
        </h3>
        <p className={TV_MUTED}>
          <T>
            Open host access settings on your computer and create a pairing link. Enter the link or
            code here.
          </T>
        </p>
        <TvButton
          silk
          compact
          onClick={() => {
            setError(null);
            setAdding(true);
          }}
        >
          <T>Connect to a host</T>
        </TvButton>
        {adding ? (
          <AddEnvironmentDialog
            open
            routeTarget={null}
            error={error}
            savedEnvironments={environments}
            onOpenChange={setAdding}
            onErrorChange={setError}
          />
        ) : null}
      </TvCard>
      {host?.connection.phase === "connected" ? (
        <TvHostAccess key={host.environmentId} environment={host} />
      ) : null}
    </>
  );
}

function TvHostRow({
  environment,
  active,
  onSelect,
}: {
  environment: EnvironmentPresentation;
  active: boolean;
  onSelect: (id: EnvironmentId) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const id = environment.environmentId;
  const connected = environment.connection.phase === "connected";
  const primary = environment.entry.target._tag === "PrimaryConnectionTarget";
  const canOperate = useEnvironmentScope(id, AuthOrchestrationOperateScope);
  const canManage = useEnvironmentScope(id, AuthAccessWriteScope);
  const probe = useAtomCommand(probeEnvironment, { reportFailure: false });
  const retry = useAtomCommand(environmentCatalog.retryNow, { reportFailure: false });
  const setEnabled = useAtomCommand(environmentCatalog.setEnabled, { reportFailure: false });
  const remove = useAtomCommand(environmentCatalog.remove, { reportFailure: false });
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  async function run(action: "test" | "toggle" | "remove") {
    if (busy || (primary && action !== "test")) return;
    setBusy(true);
    setNotice(null);
    const startedAt = performance.now();
    const result =
      action === "test"
        ? connected
          ? await probe({ environmentId: id, input: {} })
          : await retry(id)
        : action === "toggle"
          ? await setEnabled({ environmentId: id, enabled: !environment.entry.enabled })
          : await remove(id);
    setBusy(false);
    setConfirm(false);
    if (result._tag === "Failure") setNotice(gt("The host action failed. Try again."));
    else if (action === "test")
      setNotice(
        connected
          ? gt("Host replied in {ms} ms.", { ms: Math.round(performance.now() - startedAt) })
          : gt("Connection retry requested."),
      );
  }

  return (
    <TvCard className="grid gap-2 p-3">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="font-semibold">{environment.label}</h3>
        {active ? (
          <span className="rounded-full bg-(--silk-surface-selected) px-2 text-tv-small">
            <T>Active host</T>
          </span>
        ) : null}
        {connected ? (
          <span className="text-tv-small text-(--silk-violet)">
            {canManage ? (
              <T>Access manager</T>
            ) : canOperate ? (
              <T>Can operate agents</T>
            ) : (
              <T>Limited access</T>
            )}
          </span>
        ) : null}
      </div>
      <p className={TV_MUTED}>
        {connectionStatusText(environment.connection, m)}{" "}
        <TvHostLatency environment={environment} />
      </p>
      <div className="flex flex-wrap gap-2">
        {!active ? (
          <TvButton
            compact
            disabled={busy || !environment.entry.enabled}
            onClick={() => onSelect(id)}
          >
            <T>Switch host</T>
          </TvButton>
        ) : null}
        <TvButton
          compact
          disabled={busy || !environment.entry.enabled}
          onClick={() => void run("test")}
        >
          <T>Test connection</T>
        </TvButton>
        {!primary ? (
          <TvButton compact disabled={busy} onClick={() => void run("toggle")}>
            {environment.entry.enabled ? <T>Disconnect</T> : <T>Reconnect</T>}
          </TvButton>
        ) : null}
        {!primary && !environment.relayManaged ? (
          <TvButton compact disabled={busy || confirm} onClick={() => setConfirm(true)}>
            <T>Forget host</T>
          </TvButton>
        ) : null}
        {confirm ? (
          <>
            <TvButton disabled={busy} onClick={() => void run("remove")}>
              <T>Confirm forgetting this host</T>
            </TvButton>
            <TvButton disabled={busy} onClick={() => setConfirm(false)}>
              <T>Cancel</T>
            </TvButton>
          </>
        ) : null}
      </div>
      {notice ? <p role="status">{notice}</p> : null}
    </TvCard>
  );
}

function TvHostLatency({ environment }: { environment: EnvironmentPresentation }) {
  const gt = useGT();
  if (environment.connection.phase !== "connected") return null;
  return (
    <span
      aria-label={gt("Last host round-trip time")}
      className="font-mono"
      ref={tickTextContent(() => {
        const latency = lastServerRoundTripMs(environment.environmentId);
        return latency === null ? "–" : gt("{ms} ms", { ms: Math.round(latency) });
      }, true)}
    />
  );
}

function TvHostAccess({ environment }: { environment: EnvironmentPresentation }) {
  const gt = useGT();
  const m = useMessages();
  const id = environment.environmentId;
  const canRead = useEnvironmentScope(id, AuthAccessReadScope);
  const canWrite = useEnvironmentScope(id, AuthAccessWriteScope);
  const session = useEnvironmentQuery(
    canRead ? authEnvironment.accessChanges({ environmentId: id, input: null }) : null,
    m,
  );
  const prepared = usePreparedConnection(id);
  const managedDenial = managedCapabilityDenial(useManagedPolicy(id), "remoteClients", m);
  const mint = useAtomCommand(authEnvironment.createPairingCredential, { reportFailure: false });
  const revoke = useAtomCommand(authEnvironment.revokeClient, { reportFailure: false });
  const [created, setCreated] = useState<AuthPairingCredentialResult | null>(null);
  const [accessAttempt, setAccessAttempt] = useState(0);
  const pendingAccess = canRead && session.isPending && !session.data && !session.error;
  const slowAccess = useDelayedStatus(`${id}:${accessAttempt}`, pendingAccess ? true : null, 5_000);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<string | null>(null);
  const { copyToClipboard, isCopied } = useCopyToClipboard();
  const hostUrl =
    prepared._tag === "Some" && prepared.value.target._tag !== "RelayConnectionTarget"
      ? tvExternalUrl(prepared.value.httpBaseUrl)
      : undefined;
  const url = hostUrl && created ? resolveDesktopPairingUrl(hostUrl, created.credential) : null;
  const clients =
    session.data?.type === "snapshot"
      ? session.data.payload.clientSessions.filter((entry) => !entry.current)
      : [];

  async function createPairing() {
    if (busy || !hostUrl || managedDenial || !readEnvironmentScope(id, AuthAccessWriteScope))
      return;
    const scopes = AuthStandardClientScopes.filter((scope) => readEnvironmentScope(id, scope));
    if (!scopes.length) return;
    setBusy(true);
    setNotice(null);
    const result = await mint({ environmentId: id, input: { scopes } });
    setBusy(false);
    if (result._tag === "Success") setCreated(result.value);
    else setNotice(gt("Could not create a pairing URL."));
  }

  function retryAccess() {
    setAccessAttempt((attempt) => attempt + 1);
    session.refresh();
  }

  return (
    <TvCard className="space-y-2 p-3">
      <h3 className="font-semibold">
        <T>Host access</T>
      </h3>
      {canWrite && hostUrl && !managedDenial ? (
        <TvButton compact disabled={busy} onClick={() => void createPairing()}>
          <T>Create one-time pairing link</T>
        </TvButton>
      ) : null}
      {url ? (
        <>
          <label className="grid gap-2">
            <T>One-time pairing URL</T>
            <input className={TV_FIELD} readOnly value={url} />
          </label>
          <div className="flex flex-wrap gap-2">
            <TvButton onClick={() => void copyToClipboard(url, undefined)}>
              {isCopied ? <T>Copied</T> : <T>Copy link</T>}
            </TvButton>
            <TvButton onClick={() => setCreated(null)}>
              <T>Hide link</T>
            </TvButton>
          </div>
        </>
      ) : null}
      {!canRead ? (
        <p role="status" className={TV_MUTED}>
          <T>This connection does not have permission to view authorized clients.</T>
        </p>
      ) : session.error ? (
        <TvEmpty retry={retryAccess}>{session.error}</TvEmpty>
      ) : slowAccess ? (
        <TvEmpty retry={retryAccess}>
          <T>The host has not responded with its authorized clients.</T>
        </TvEmpty>
      ) : pendingAccess ? (
        <p role="status" className={TV_MUTED}>
          <T>Loading authorized clients</T>
        </p>
      ) : session.data && clients.length === 0 ? (
        <p className={TV_MUTED}>
          <T>No other clients are authorized on this host.</T>
        </p>
      ) : null}
      {clients.map((client) => (
        <div key={client.sessionId} className="flex flex-wrap items-center gap-2">
          <span>
            {/* oxlint-disable-next-line t3code/no-rpc-permission-bypass -- client is authorized session display metadata */}
            {client.client.label ?? client.subject}
          </span>
          {canWrite ? (
            confirm === client.sessionId ? (
              <>
                <TvButton
                  disabled={busy}
                  onClick={async () => {
                    if (!readEnvironmentScope(id, AuthAccessWriteScope)) return;
                    setBusy(true);
                    const result = await revoke({
                      environmentId: id,
                      input: { sessionId: client.sessionId },
                    });
                    setBusy(false);
                    setConfirm(null);
                    setNotice(
                      result._tag === "Success"
                        ? gt("Client access revoked.")
                        : gt("Could not revoke client access."),
                    );
                  }}
                >
                  <T>Confirm revoke</T>
                </TvButton>
                <TvButton disabled={busy} onClick={() => setConfirm(null)}>
                  <T>Cancel</T>
                </TvButton>
              </>
            ) : (
              <TvButton disabled={busy} onClick={() => setConfirm(client.sessionId)}>
                <T>Revoke access</T>
              </TvButton>
            )
          ) : null}
        </div>
      ))}
      {notice ? <p role="status">{notice}</p> : null}
    </TvCard>
  );
}

function TvLanguageSettings() {
  const gt = useGT();
  const language = useClientSettings((settings) => settings.language);
  const selected = SUPPORTED_LOCALES.includes(language) ? language : SYSTEM_LANGUAGE;
  const title = gt("Language");
  return (
    <TvCard className="space-y-2">
      <h3 className="font-semibold">{title}</h3>
      <div role="group" aria-label={title} className="flex flex-wrap gap-2">
        {[SYSTEM_LANGUAGE, ...SUPPORTED_LOCALES].map((locale) => (
          <TvButton
            key={locale}
            lang={locale === SYSTEM_LANGUAGE ? undefined : locale}
            aria-pressed={locale === selected}
            silk={locale === selected}
            onClick={() => {
              if (locale !== selected) void updateClientSettings({ language: locale });
            }}
          >
            {locale === SYSTEM_LANGUAGE ? gt("System default") : nativeLanguageName(locale)}
          </TvButton>
        ))}
      </div>
    </TvCard>
  );
}

function TvDisplaySettings() {
  const gt = useGT();
  const idleSelectId = useId();
  const intervalSelectId = useId();
  const [preferences, setPreferences] = useTvPreferences();
  return (
    <>
      <TvLanguageSettings />
      <TvCard className="space-y-2">
        <h3 className="font-semibold">
          <T>Task notifications</T>
        </h3>
        <div className="flex flex-wrap gap-2">
          <TvButton
            aria-pressed={preferences.completionSoundEnabled}
            onClick={() =>
              setPreferences((previous) => ({
                ...previous,
                completionSoundEnabled: !previous.completionSoundEnabled,
              }))
            }
          >
            <T>Task completion sound</T>
          </TvButton>
          <TvButton
            onClick={async () => {
              await unlockNotificationAudio();
              await playNotificationSound("completion", () => true);
            }}
          >
            <Volume2Icon className="size-5" aria-hidden="true" />
            <T>Preview chime</T>
          </TvButton>
        </div>
      </TvCard>
      <TvCard className="space-y-3">
        <h3 className="font-semibold">
          <T>Ambient screensaver</T>
        </h3>
        <TvButton
          compact
          aria-pressed={preferences.keepScreenOn}
          onClick={() =>
            setPreferences((previous) => ({ ...previous, keepScreenOn: !previous.keepScreenOn }))
          }
        >
          <T>Keep screen on</T>
        </TvButton>
        <div className="grid gap-2 sm:grid-cols-2">
          <div className="grid min-w-0 gap-1.5">
            <label htmlFor={idleSelectId} id={`${idleSelectId}-label`}>
              <T>Enter standby after</T>
            </label>
            <TvSelect
              id={idleSelectId}
              labelledBy={`${idleSelectId}-label`}
              value={preferences.screensaverIdleMinutes}
              options={TV_IDLE_MINUTES.map((minutes) => ({
                value: minutes,
                label:
                  minutes === 0
                    ? gt("Off", { $context: "TV automatic standby" })
                    : minutes < 1
                      ? gt("{seconds} sec", { seconds: minutes * 60 })
                      : gt("{minutes} min", { minutes }),
              }))}
              onValueChange={(minutes) =>
                setPreferences((previous) => ({ ...previous, screensaverIdleMinutes: minutes }))
              }
            />
          </div>
          <div className="grid min-w-0 gap-1.5">
            <label htmlFor={intervalSelectId} id={`${intervalSelectId}-label`}>
              <T>Time per standby slide</T>
            </label>
            <TvSelect
              id={intervalSelectId}
              labelledBy={`${intervalSelectId}-label`}
              value={preferences.screensaverIntervalSeconds}
              options={TV_CAROUSEL_SECONDS.map((seconds) => ({
                value: seconds,
                label: gt("{seconds} sec", { seconds }),
              }))}
              onValueChange={(seconds) =>
                setPreferences((previous) => ({ ...previous, screensaverIntervalSeconds: seconds }))
              }
            />
          </div>
        </div>
      </TvCard>
      <TvCard className="space-y-2">
        <h3 className="font-semibold">
          <T>TV zoom</T>
        </h3>
        <div role="group" aria-label={gt("TV zoom")} className="flex flex-wrap gap-2">
          {([100, 115, 130] as const).map((tvScale) => (
            <TvButton
              key={tvScale}
              aria-pressed={preferences.tvScale === tvScale}
              onClick={() => setPreferences((previous) => ({ ...previous, tvScale }))}
            >
              {tvScale}%
            </TvButton>
          ))}
        </div>
      </TvCard>
      <TvCard className="space-y-2">
        <h3 className="font-semibold">
          <T>TV Overscan</T>
        </h3>
        <p className={TV_MUTED}>
          <T>Add space at the edges if your TV clips the picture.</T>
        </p>
        <TvButton
          aria-pressed={preferences.overscanSafeArea}
          onClick={() =>
            setPreferences((previous) => ({
              ...previous,
              overscanSafeArea: !previous.overscanSafeArea,
            }))
          }
        >
          <T>Overscan safe area</T>
        </TvButton>
      </TvCard>
      <TvCard>
        <label className="grid gap-2">
          {gt("Night dimming: {percent}%", { percent: preferences.nightDimming })}
          <input
            className="min-h-12 accent-(--silk-violet)"
            type="range"
            min={0}
            max={60}
            step={5}
            value={preferences.nightDimming}
            onChange={(event) => {
              const nightDimming = event.currentTarget.valueAsNumber;
              setPreferences((previous) => ({ ...previous, nightDimming }));
            }}
          />
        </label>
      </TvCard>
    </>
  );
}

function TvVoiceSettings() {
  const gt = useGT();
  const destination = useVoiceTranscriptionDestination();
  const [{ quickReplies }, setPreferences] = useTvPreferences();
  const [draft, setDraft] = useState("");
  const trimmed = draft.trim();
  return (
    <>
      <TvCard className="space-y-2">
        <h3 className="font-semibold">
          <T>Voice input</T>
        </h3>
        <p>
          {destination.label
            ? gt("Transcription destination: {destination}", { destination: destination.label })
            : gt("No transcription destination is configured.")}
        </p>
        <p className={TV_MUTED}>
          <T>If voice input is unavailable, use dictation on your TV keyboard.</T>
        </p>
      </TvCard>
      <TvCard className="space-y-3">
        <h3 className="font-semibold">
          <T>Quick replies</T>
        </h3>
        <p className={TV_MUTED}>
          <T>Tap a reply in the workspace to put it in the draft without sending it.</T>
        </p>
        {quickReplies === undefined ? (
          <p className={TV_MUTED}>
            <T>Using the default quick replies.</T>
          </p>
        ) : null}
        <div className="flex flex-wrap gap-2">
          {quickReplies?.map((reply) => (
            <TvButton
              key={reply}
              aria-label={gt("Remove quick reply: {reply}", { reply })}
              onClick={() =>
                setPreferences((previous) => ({
                  ...previous,
                  quickReplies: previous.quickReplies?.filter((entry) => entry !== reply) ?? [],
                }))
              }
            >
              {reply} <span aria-hidden="true">×</span>
            </TvButton>
          ))}
        </div>
        <form
          className="flex flex-wrap gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (!trimmed || quickReplies?.includes(trimmed) || (quickReplies?.length ?? 0) >= 8)
              return;
            setPreferences((previous) => ({
              ...previous,
              quickReplies: [...(previous.quickReplies ?? []), trimmed],
            }));
            setDraft("");
          }}
        >
          <input
            className={`${TV_FIELD} flex-1`}
            value={draft}
            maxLength={200}
            aria-label={gt("New quick reply")}
            placeholder={gt("New quick reply")}
            onChange={(event) => setDraft(event.currentTarget.value)}
          />
          <TvButton
            silk
            type="submit"
            disabled={
              !trimmed || quickReplies?.includes(trimmed) || (quickReplies?.length ?? 0) >= 8
            }
          >
            <T>Add quick reply</T>
          </TvButton>
          {quickReplies !== undefined ? (
            <TvButton
              onClick={() => setPreferences(({ quickReplies: _replies, ...previous }) => previous)}
            >
              <T>Restore defaults</T>
            </TvButton>
          ) : null}
        </form>
      </TvCard>
    </>
  );
}

function TvScheduledTasks({ environment }: { environment: EnvironmentPresentation | undefined }) {
  const m = useMessages();
  const id = environment?.environmentId ?? null;
  const canRead = useEnvironmentScope(id, AuthOrchestrationReadScope);
  const query = useEnvironmentQuery(
    id && canRead && environment?.connection.phase === "connected"
      ? serverEnvironment.scheduledTasksLive({ environmentId: id, input: {} })
      : null,
    m,
  );
  const tasks = query.data?.tasks;
  if (!id || environment?.connection.phase !== "connected")
    return (
      <TvEmpty>
        <T>Select a connected host to manage tasks.</T>
      </TvEmpty>
    );
  if (!canRead)
    return (
      <TvEmpty>
        <T>This connection cannot read scheduled tasks.</T>
      </TvEmpty>
    );
  if (!tasks?.length)
    return (
      <TvEmpty pending={query.isPending} retry={query.error ? query.refresh : undefined}>
        {query.error ?? <T>No scheduled tasks on this host.</T>}
      </TvEmpty>
    );
  return (
    <>
      <p className={TV_MUTED}>{environment.label}</p>
      {tasks.map((task) => (
        <TvTaskRow key={`${id}:${task.id}`} environmentId={id} task={task} />
      ))}
    </>
  );
}

function TvTaskRow({ environmentId, task }: { environmentId: EnvironmentId; task: ScheduledTask }) {
  const gt = useGT();
  const canToggle = useAtomValue(
    serverEnvironment.setScheduledTaskEnabled.permissionAtom(environmentId),
  );
  const canRun = useAtomValue(serverEnvironment.runScheduledTaskNow.permissionAtom(environmentId));
  const toggle = useAtomCommand(serverEnvironment.setScheduledTaskEnabled, {
    reportFailure: false,
  });
  const run = useAtomCommand(serverEnvironment.runScheduledTaskNow, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  async function change(action: "toggle" | "run") {
    if (busy || (action === "toggle" ? !canToggle : !canRun)) return;
    setBusy(true);
    setNotice(null);
    const result =
      action === "toggle"
        ? await toggle({ environmentId, input: { id: task.id, enabled: !task.enabled } })
        : await run({ environmentId, input: { id: task.id } });
    setBusy(false);
    if (result._tag === "Failure") setNotice(gt("Could not update scheduled task."));
    else if (action === "run") setNotice(gt("Run requested."));
  }
  return (
    <TvCard className="space-y-2">
      <h3 className="font-semibold">{task.title}</h3>
      <p className={`${TV_MUTED} line-clamp-2`}>{task.prompt}</p>
      <div className="flex flex-wrap gap-2">
        <TvButton
          aria-pressed={task.enabled}
          disabled={busy || !canToggle}
          onClick={() => void change("toggle")}
        >
          {task.enabled ? <T>Enabled</T> : <T>Disabled</T>}
        </TvButton>
        <TvButton
          disabled={busy || !canRun || task.schedule.type === "webhook"}
          onClick={() => void change("run")}
        >
          <T>Run now</T>
        </TvButton>
      </div>
      {notice ? <p role="status">{notice}</p> : null}
    </TvCard>
  );
}

function TvDiagnostics({
  environment,
  networkStatus,
}: {
  environment: EnvironmentPresentation | undefined;
  networkStatus: string;
}) {
  const m = useMessages();
  return (
    <TvCard>
      <dl className="grid grid-cols-[minmax(0,1fr)_minmax(0,2fr)] gap-3 wrap-anywhere">
        <dt>
          <T>TV client version</T>
        </dt>
        <dd>{APP_VERSION}</dd>
        <dt>
          <T>Network</T>
        </dt>
        <dd>
          {networkStatus === "online" ? (
            <T>Online</T>
          ) : networkStatus === "offline" ? (
            <T>Offline</T>
          ) : (
            <T>Unknown</T>
          )}
        </dd>
        <dt>
          <T>Host</T>
        </dt>
        <dd>{environment?.label ?? "–"}</dd>
        <dt>
          <T>Host address</T>
        </dt>
        <dd>{environment?.displayUrl ?? "–"}</dd>
        <dt>
          <T>Host version</T>
        </dt>
        <dd>{environment?.serverConfig?.environment.serverVersion ?? "–"}</dd>
        <dt>WebSocket</dt>
        <dd>{environment ? connectionStatusText(environment.connection, m) : "–"}</dd>
        <dt>
          <T>Round-trip time</T>
        </dt>
        <dd>
          {environment?.connection.phase === "connected" ? (
            <TvHostLatency environment={environment} />
          ) : (
            "–"
          )}
        </dd>
        {environment?.connection.traceId ? (
          <>
            <dt>
              <T>Trace ID</T>
            </dt>
            <dd>{environment.connection.traceId}</dd>
          </>
        ) : null}
      </dl>
    </TvCard>
  );
}
