import { useAtomValue } from "@effect/atom-react";
import {
  canAcceptDevinCloudProposal,
  devinSshHostFormOf,
  devinSshHostFromForm,
  devinSshHostIdFor,
  emptyDevinSshHostForm,
  parseDevinCloudListInput,
  type DevinSshHostForm,
} from "@t3tools/client-runtime/devin-cloud";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  DevinCloudGateVerdict,
  DevinCloudSession,
  DevinSshGateProposalResult,
  DevinSshHost,
  DevinSshSession,
  DevinSshTestHostResult,
} from "@t3tools/contracts/devinCloud";
import { DevinCloudSettings as DevinCloudSettingsSchema } from "@t3tools/contracts/settings";
import type { DevinCloudSettings as DevinCloudSettingsValue } from "@t3tools/contracts/settings";
import * as Equal from "effect/Equal";
import { T, useGT, useMessages, Var } from "gt-react";
import { ExternalLinkIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import { ensureLocalApi } from "../../localApi";
import { cn } from "../../lib/utils";
import { useEnvironmentQuery } from "../../state/query";
import { devinCloudEnvironment } from "../../state/devinCloud";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { RefreshIcon } from "../ui/refresh-icon";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { ProviderSettingsForm } from "./ProviderSettingsForm";
import { useSearchableSetting } from "./settingsSearch";
import { SettingsRow, SettingsSection } from "./settingsLayout";

type Busy = "create" | "get" | "message" | "terminate" | "gate" | "accept" | null;

/**
 * Devin Cloud on one environment: credentials, remote sessions, and the
 * SRP gate over a finished session's result, which needs human approval.
 */
export function DevinCloudSettings({
  environmentId,
  environmentLabel,
  readOnly,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly readOnly: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const searchableSetting = useSearchableSetting();
  const saved = useEnvironmentSettings(environmentId, (settings) => settings.devinCloud);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: "save Devin Cloud settings",
  });
  const listQuery = useEnvironmentQuery(
    devinCloudEnvironment.listSessions({ environmentId, input: {} }),
    m,
  );
  const createSession = useAtomCommand(devinCloudEnvironment.createSession, {
    label: "devin cloud create session",
  });
  const getSession = useAtomCommand(devinCloudEnvironment.getSession, {
    label: "devin cloud get session",
  });
  const sendMessage = useAtomCommand(devinCloudEnvironment.sendMessage, {
    label: "devin cloud send message",
  });
  const terminateSession = useAtomCommand(devinCloudEnvironment.terminateSession, {
    label: "devin cloud terminate session",
  });
  const gateProposal = useAtomCommand(devinCloudEnvironment.gateProposal, {
    label: "devin cloud gate proposal",
  });
  const acceptProposal = useAtomCommand(devinCloudEnvironment.acceptProposal, {
    label: "devin cloud accept proposal",
  });
  const canCreate = useAtomValue(devinCloudEnvironment.createSession.permissionAtom(environmentId));
  const canSend = useAtomValue(devinCloudEnvironment.sendMessage.permissionAtom(environmentId));
  const canTerminate = useAtomValue(
    devinCloudEnvironment.terminateSession.permissionAtom(environmentId),
  );
  const canGate = useAtomValue(devinCloudEnvironment.gateProposal.permissionAtom(environmentId));
  const canAccept = useAtomValue(
    devinCloudEnvironment.acceptProposal.permissionAtom(environmentId),
  );
  const sshTestHost = useAtomCommand(devinCloudEnvironment.sshTestHost, {
    label: "devin ssh test host",
  });
  const sshStartSession = useAtomCommand(devinCloudEnvironment.sshStartSession, {
    label: "devin ssh start session",
  });
  const sshGetSession = useAtomCommand(devinCloudEnvironment.sshGetSession, {
    label: "devin ssh get session",
  });
  const sshTerminateSession = useAtomCommand(devinCloudEnvironment.sshTerminateSession, {
    label: "devin ssh terminate session",
  });
  const sshGateProposal = useAtomCommand(devinCloudEnvironment.sshGateProposal, {
    label: "devin ssh gate proposal",
  });
  const canSshTest = useAtomValue(devinCloudEnvironment.sshTestHost.permissionAtom(environmentId));
  const canSshStart = useAtomValue(
    devinCloudEnvironment.sshStartSession.permissionAtom(environmentId),
  );
  const canSshTerminate = useAtomValue(
    devinCloudEnvironment.sshTerminateSession.permissionAtom(environmentId),
  );
  const canSshGate = useAtomValue(
    devinCloudEnvironment.sshGateProposal.permissionAtom(environmentId),
  );

  const [savingSettings, setSavingSettings] = useState(false);
  const [busy, setBusy] = useState<Busy>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [overrides, setOverrides] = useState<Readonly<Record<string, DevinCloudSession>>>({});
  const [prompt, setPrompt] = useState("");
  const [title, setTitle] = useState("");
  const [repos, setRepos] = useState("");
  const [createCwd, setCreateCwd] = useState("");
  const [message, setMessage] = useState("");
  const [gateCwd, setGateCwd] = useState("");
  const [gateDiff, setGateDiff] = useState("");
  const [gatePaths, setGatePaths] = useState("");
  const [verdict, setVerdict] = useState<DevinCloudGateVerdict | null>(null);
  const [approved, setApproved] = useState(false);
  const [accepted, setAccepted] = useState(false);
  const [hostForm, setHostForm] = useState<DevinSshHostForm>(emptyDevinSshHostForm);
  const [editingHostId, setEditingHostId] = useState<string | null>(null);
  const [sshBusy, setSshBusy] = useState<string | null>(null);
  const [sshTestResults, setSshTestResults] = useState<
    Readonly<Record<string, DevinSshTestHostResult>>
  >({});
  const [sshHostId, setSshHostId] = useState<string | null>(null);
  const [sshPrompt, setSshPrompt] = useState("");
  const [sshLocalCwd, setSshLocalCwd] = useState("");
  const [sshRemoteCwd, setSshRemoteCwd] = useState("");
  const [sshSessions, setSshSessions] = useState<ReadonlyArray<DevinSshSession>>([]);
  const [selectedSshId, setSelectedSshId] = useState<string | null>(null);
  const [sshGate, setSshGate] = useState<DevinSshGateProposalResult | null>(null);
  const [sshApproved, setSshApproved] = useState(false);

  const configured = listQuery.data?.configured;
  const apiVersion = listQuery.data?.apiVersion;
  const sessions = (listQuery.data?.sessions ?? []).map(
    (session) => overrides[session.sessionId] ?? session,
  );
  const selected =
    selectedId === null
      ? null
      : (sessions.find((session) => session.sessionId === selectedId) ??
        overrides[selectedId] ??
        null);

  const reportFailure = (failureTitle: string, error: unknown) => {
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: failureTitle,
        description: thrownErrorMessage(error, m) ?? String(error),
      }),
    );
  };

  const remember = (session: DevinCloudSession) => {
    setOverrides((current) => ({ ...current, [session.sessionId]: session }));
    setSelectedId(session.sessionId);
  };

  const wikiAutoUpdate = (
    saved as
      | {
          readonly wikiAutoUpdate?: {
            readonly enabled?: boolean;
            readonly intervalMinutes?: number;
          };
        }
      | undefined
  )?.wikiAutoUpdate;
  const wikiAutoUpdateEnabled = wikiAutoUpdate?.enabled ?? true;
  const wikiAutoUpdateInterval = wikiAutoUpdate?.intervalMinutes ?? 60;

  const saveSettings = async (
    fields: Partial<DevinCloudSettingsValue> & Record<string, unknown>,
  ): Promise<boolean> => {
    setSavingSettings(true);
    const result = await updateSettings({
      environmentId,
      input: { patch: { devinCloud: fields } },
    });
    setSavingSettings(false);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        reportFailure(gt`Could not save Devin Cloud settings`, squashAtomCommandFailure(result));
      }
      return false;
    }
    listQuery.refresh();
    return true;
  };

  const runCreate = async () => {
    if (busy !== null || readOnly || !canCreate || prompt.trim().length === 0) return;
    const repoList = parseDevinCloudListInput(repos);
    setBusy("create");
    const result = await createSession({
      environmentId,
      input: {
        prompt: prompt.trim(),
        ...(createCwd.trim() ? { cwd: createCwd.trim() } : {}),
        ...(title.trim() ? { title: title.trim() } : {}),
        ...(repoList.length > 0 ? { repos: repoList } : {}),
      },
    });
    setBusy(null);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        reportFailure(
          gt`Could not create the Devin Cloud session`,
          squashAtomCommandFailure(result),
        );
      }
      return;
    }
    remember(result.value);
    if (createCwd.trim()) setGateCwd(createCwd.trim());
    setPrompt("");
    setVerdict(null);
    setApproved(false);
    setAccepted(false);
    listQuery.refresh();
  };

  const runSelect = async (sessionId: string) => {
    setSelectedId(sessionId);
    setVerdict(null);
    setApproved(false);
    setAccepted(false);
    if (busy !== null) return;
    setBusy("get");
    const result = await getSession({ environmentId, input: { sessionId } });
    setBusy(null);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        reportFailure(gt`Could not load the Devin Cloud session`, squashAtomCommandFailure(result));
      }
      return;
    }
    remember(result.value);
  };

  const runSendMessage = async () => {
    if (busy !== null || readOnly || !canSend || selected === null || message.trim().length === 0)
      return;
    setBusy("message");
    const result = await sendMessage({
      environmentId,
      input: { sessionId: selected.sessionId, message: message.trim() },
    });
    setBusy(null);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        reportFailure(
          gt`Could not message the Devin Cloud session`,
          squashAtomCommandFailure(result),
        );
      }
      return;
    }
    remember(result.value);
    setMessage("");
    listQuery.refresh();
  };

  const runTerminate = async () => {
    if (busy !== null || readOnly || !canTerminate || selected === null) return;
    const confirmed = await ensureLocalApi().dialogs.confirm(
      gt`Terminate Devin Cloud session "${{ session: selected.title ?? selected.sessionId }}"? A terminated session cannot be resumed.`,
      { variant: "destructive" },
    );
    if (!confirmed) return;
    setBusy("terminate");
    const result = await terminateSession({
      environmentId,
      input: { sessionId: selected.sessionId },
    });
    setBusy(null);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        reportFailure(
          gt`Could not terminate the Devin Cloud session`,
          squashAtomCommandFailure(result),
        );
      }
      return;
    }
    remember(result.value);
    listQuery.refresh();
  };

  const gateInput = () => {
    const changedPaths = parseDevinCloudListInput(gatePaths);
    return {
      sessionId: selected?.sessionId ?? "",
      cwd: gateCwd.trim(),
      ...(gateDiff.trim() ? { diff: gateDiff } : {}),
      ...(changedPaths.length > 0 ? { changedPaths } : {}),
    };
  };

  const runGate = async () => {
    if (busy !== null || !canGate || selected === null || gateCwd.trim().length === 0) return;
    setBusy("gate");
    setApproved(false);
    setAccepted(false);
    const result = await gateProposal({ environmentId, input: gateInput() });
    setBusy(null);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        reportFailure(gt`Could not evaluate the SRP gate`, squashAtomCommandFailure(result));
      }
      return;
    }
    setVerdict(result.value);
  };

  const runAccept = async () => {
    if (
      !canAcceptDevinCloudProposal({
        verdict,
        approved,
        busy: busy !== null,
        readOnly,
      }) ||
      !canAccept ||
      selected === null ||
      gateCwd.trim().length === 0
    )
      return;
    setBusy("accept");
    const result = await acceptProposal({
      environmentId,
      input: { ...gateInput(), approved: true },
    });
    setBusy(null);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        reportFailure(
          gt`Could not accept the Devin Cloud proposal`,
          squashAtomCommandFailure(result),
        );
      }
      return;
    }
    setVerdict(result.value.verdict);
    setAccepted(result.value.accepted);
    setApproved(false);
    if (result.value.accepted) {
      toastManager.add({ type: "success", title: gt`Devin Cloud proposal accepted` });
    }
  };

  const sshHosts: ReadonlyArray<DevinSshHost> = saved?.sshHosts ?? [];
  const selectedSshHost = sshHosts.find((host) => host.id === sshHostId) ?? sshHosts[0] ?? null;
  const selectedSshSession =
    sshSessions.find((session) => session.sessionId === selectedSshId) ?? null;

  const rememberSshSession = (session: DevinSshSession) => {
    setSshSessions((current) => [
      session,
      ...current.filter((entry) => entry.sessionId !== session.sessionId),
    ]);
    setSelectedSshId(session.sessionId);
  };

  const saveSshHosts = async (next: ReadonlyArray<DevinSshHost>): Promise<boolean> =>
    saveSettings({ sshHosts: [...next] });

  const runSaveHost = async () => {
    if (readOnly || sshBusy !== null) return;
    const id = editingHostId ?? devinSshHostIdFor(hostForm.label, sshHosts);
    const host = devinSshHostFromForm(id, hostForm);
    if (host === null) {
      reportFailure(
        gt`Check the SSH host fields`,
        gt`Label and host are required; host, user and command cannot start with "-" or contain shell syntax, and the port must be 1-65535.`,
      );
      return;
    }
    setSshBusy("save-host");
    const savedHosts = await saveSshHosts(
      editingHostId === null
        ? [...sshHosts, host]
        : sshHosts.map((entry) => (entry.id === editingHostId ? host : entry)),
    );
    setSshBusy(null);
    if (savedHosts) {
      setHostForm(emptyDevinSshHostForm);
      setEditingHostId(null);
      setSshHostId(host.id);
    }
  };

  const runDeleteHost = async (host: DevinSshHost) => {
    if (readOnly || sshBusy !== null) return;
    const confirmed = await ensureLocalApi().dialogs.confirm(
      gt`Remove SSH host "${{ host: host.label }}"? Sessions already running on it are not stopped.`,
      { variant: "destructive" },
    );
    if (!confirmed) return;
    setSshBusy("delete-host");
    await saveSshHosts(sshHosts.filter((entry) => entry.id !== host.id));
    setSshBusy(null);
    if (editingHostId === host.id) {
      setEditingHostId(null);
      setHostForm(emptyDevinSshHostForm);
    }
  };

  const runTestHost = async (host: DevinSshHost) => {
    if (sshBusy !== null || !canSshTest) return;
    setSshBusy(`test:${host.id}`);
    const result = await sshTestHost({ environmentId, input: { hostId: host.id } });
    setSshBusy(null);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        reportFailure(gt`Could not test the SSH host`, squashAtomCommandFailure(result));
      }
      return;
    }
    setSshTestResults((current) => ({ ...current, [host.id]: result.value }));
  };

  const runStartSshSession = async () => {
    if (
      readOnly ||
      sshBusy !== null ||
      !canSshStart ||
      selectedSshHost === null ||
      sshPrompt.trim().length === 0
    )
      return;
    setSshBusy("start");
    const result = await sshStartSession({
      environmentId,
      input: {
        hostId: selectedSshHost.id,
        prompt: sshPrompt.trim(),
        ...(sshLocalCwd.trim() ? { cwd: sshLocalCwd.trim() } : {}),
        ...(sshRemoteCwd.trim() ? { remoteCwd: sshRemoteCwd.trim() } : {}),
      },
    });
    setSshBusy(null);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        reportFailure(gt`Could not start the SSH session`, squashAtomCommandFailure(result));
      }
      return;
    }
    rememberSshSession(result.value);
    setSshPrompt("");
    setSshGate(null);
    setSshApproved(false);
  };

  const runRefreshSshSession = async (sessionId: string) => {
    const result = await sshGetSession({ environmentId, input: { sessionId } });
    if (result._tag === "Success") rememberSshSession(result.value);
  };

  const runTerminateSshSession = async (session: DevinSshSession) => {
    if (readOnly || sshBusy !== null || !canSshTerminate) return;
    setSshBusy("terminate");
    const result = await sshTerminateSession({
      environmentId,
      input: { sessionId: session.sessionId },
    });
    setSshBusy(null);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        reportFailure(gt`Could not terminate the SSH session`, squashAtomCommandFailure(result));
      }
      return;
    }
    rememberSshSession(result.value);
  };

  const runSshGate = async (approvedInput: boolean) => {
    if (
      sshBusy !== null ||
      !canSshGate ||
      selectedSshSession === null ||
      sshLocalCwd.trim().length === 0
    )
      return;
    setSshBusy(approvedInput ? "ssh-accept" : "ssh-gate");
    const result = await sshGateProposal({
      environmentId,
      input: {
        sessionId: selectedSshSession.sessionId,
        cwd: sshLocalCwd.trim(),
        ...(approvedInput ? { approved: true } : {}),
      },
    });
    setSshBusy(null);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        reportFailure(gt`Could not evaluate the SRP gate`, squashAtomCommandFailure(result));
      }
      return;
    }
    setSshGate(result.value);
    if (result.value.accepted) {
      setSshApproved(false);
      toastManager.add({ type: "success", title: gt`SSH proposal accepted` });
    }
  };

  const runningSshSessionId =
    selectedSshSession?.status === "running" ? selectedSshSession.sessionId : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls the running SSH session's server-side status and output
  useEffect(() => {
    if (runningSshSessionId === null) return;
    const interval = window.setInterval(() => {
      void sshGetSession({ environmentId, input: { sessionId: runningSshSessionId } }).then(
        (result) => {
          if (result._tag === "Success") {
            setSshSessions((current) => [
              result.value,
              ...current.filter((entry) => entry.sessionId !== result.value.sessionId),
            ]);
          }
        },
      );
    }, 3_000);
    return () => window.clearInterval(interval);
  }, [environmentId, runningSshSessionId, sshGetSession]);

  const resetGate = () => {
    setVerdict(null);
    setApproved(false);
    setAccepted(false);
  };

  return (
    <SettingsSection
      {...searchableSetting("devin-cloud")}
      description={gt`Remote Devin sessions run by ${{ environment: environmentLabel }}. A finished session is a proposal: the SRP gate judges it, and accepting it needs your explicit approval. Nothing merges itself.`}
      headerAction={
        <Button
          size="xs"
          variant="outline"
          aria-busy={listQuery.isPending}
          disabled={listQuery.isPending}
          onClick={() => listQuery.refresh()}
        >
          <RefreshIcon refreshing={listQuery.isPending} />
          <T>Refresh</T>
        </Button>
      }
    >
      <SettingsRow
        title={gt`Status`}
        description={
          configured === undefined
            ? (listQuery.error ?? gt`Reading Devin Cloud status...`)
            : configured
              ? apiVersion
                ? gt`Configured, using the Devin ${{ apiVersion }} API.`
                : gt`Configured.`
              : gt`Not configured yet. No request is sent until a key is saved.`
        }
        control={
          configured === undefined ? null : (
            <Badge variant={configured ? "success" : "secondary"}>
              {configured ? <T>Configured</T> : <T>Not configured</T>}
            </Badge>
          )
        }
      />
      {configured === false ? (
        <div className="space-y-2 px-3 py-3 text-sm text-muted-foreground sm:px-4">
          <p>
            <T>
              To connect Devin Cloud, create a service user or personal access token in your Devin
              account, then copy the organization ID from Settings → Devin API in that account.
              Paste both below; the key is stored as a secret on this environment and is never shown
              again.
            </T>
          </p>
          <p>
            <T>
              Without an organization ID the legacy API is used, which cannot message or terminate
              sessions.
            </T>
          </p>
        </div>
      ) : null}
      <fieldset disabled={readOnly || savingSettings} className="contents">
        <ProviderSettingsForm
          definition={{ settingsSchema: DevinCloudSettingsSchema }}
          value={saved ?? {}}
          idPrefix={`devin-cloud-${environmentId}`}
          environmentId={environmentId}
          onChange={(next) => {
            const fields = next ?? {};
            const changed = Object.fromEntries(
              Object.entries(fields).filter(
                ([key, value]) =>
                  !Equal.equals((saved as Record<string, unknown> | undefined)?.[key], value),
              ),
            );
            const cleared = Object.keys(saved ?? {}).filter((key) => !(key in fields));
            return saveSettings({
              ...changed,
              ...Object.fromEntries(cleared.map((key) => [key, ""])),
            } as Partial<DevinCloudSettingsValue>);
          }}
        />
      </fieldset>

      <SettingsRow
        title={gt`Keep imported DeepWiki documentation up to date`}
        description={gt`Polls DeepWiki on this environment and reimports changed pages directly, with provenance. There is no webhook; the SRP panel shows the last check and page diff.`}
        control={
          <Switch
            checked={wikiAutoUpdateEnabled}
            disabled={readOnly || savingSettings}
            aria-label={gt`Keep imported DeepWiki documentation up to date`}
            onCheckedChange={(checked) =>
              void saveSettings({
                wikiAutoUpdate: {
                  enabled: Boolean(checked),
                  intervalMinutes: wikiAutoUpdateInterval,
                },
              })
            }
          />
        }
      />
      <SettingsRow
        title={
          <label htmlFor={`devin-cloud-wiki-interval-${environmentId}`}>
            <T>Wiki check interval (minutes)</T>
          </label>
        }
        description={gt`How often the imported documentation is checked for changes.`}
        control={
          <Input
            key={`${wikiAutoUpdateEnabled}:${wikiAutoUpdateInterval}`}
            id={`devin-cloud-wiki-interval-${environmentId}`}
            type="number"
            min={5}
            max={1440}
            step={1}
            className="w-28"
            defaultValue={wikiAutoUpdateInterval}
            disabled={readOnly || savingSettings || !wikiAutoUpdateEnabled}
            onBlur={(event) => {
              const intervalMinutes = Number(event.target.value);
              if (
                Number.isFinite(intervalMinutes) &&
                intervalMinutes >= 5 &&
                intervalMinutes <= 1440 &&
                intervalMinutes !== wikiAutoUpdateInterval
              ) {
                void saveSettings({
                  wikiAutoUpdate: {
                    enabled: wikiAutoUpdateEnabled,
                    intervalMinutes: Math.round(intervalMinutes),
                  },
                });
              }
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter") event.currentTarget.blur();
            }}
          />
        }
      />

      <div className="space-y-3 px-3 py-3 sm:px-4">
        <h3 className="text-sm font-medium">
          <T>Cloud sessions</T>
        </h3>
        {listQuery.error !== null && configured !== false ? (
          <p role="alert" className="text-sm text-destructive">
            {listQuery.error}
          </p>
        ) : sessions.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            {listQuery.isPending ? <T>Loading sessions...</T> : <T>No cloud sessions yet.</T>}
          </p>
        ) : (
          <ul className="m-0 list-none space-y-2 p-0">
            {sessions.map((session) => (
              <li
                key={session.sessionId}
                className={cn(
                  "rounded-lg border border-border/60 px-3 py-2",
                  session.sessionId === selectedId && "border-primary/60 bg-primary/5",
                )}
              >
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    size="xs"
                    variant="ghost"
                    aria-pressed={session.sessionId === selectedId}
                    onClick={() => void runSelect(session.sessionId)}
                  >
                    <span className="max-w-72 truncate" dir="auto">
                      {session.title ?? session.sessionId}
                    </span>
                  </Button>
                  <Badge variant="secondary">{session.status}</Badge>
                  {session.statusDetail ? (
                    <span className="text-xs text-muted-foreground" dir="auto">
                      {session.statusDetail}
                    </span>
                  ) : null}
                  {session.acusConsumed !== undefined ? (
                    <span className="text-xs text-muted-foreground">
                      {gt`${{ acus: session.acusConsumed }} ACUs`}
                    </span>
                  ) : null}
                  {session.isArchived ? (
                    <Badge variant="outline">
                      <T>Archived</T>
                    </Badge>
                  ) : null}
                  {session.url ? (
                    <a
                      href={session.url}
                      target="_blank"
                      rel="noreferrer noopener"
                      className="inline-flex items-center gap-1 text-xs text-muted-foreground underline-offset-2 hover:underline"
                    >
                      <T>Open in Devin</T>
                      <ExternalLinkIcon aria-hidden className="size-3" />
                    </a>
                  ) : null}
                </div>
                {session.pullRequests.length > 0 ? (
                  <ul className="m-0 mt-1 list-none space-y-0.5 p-0">
                    {session.pullRequests.map((pullRequest) =>
                      pullRequest.url ? (
                        <li key={pullRequest.url} className="text-xs">
                          <a
                            href={pullRequest.url}
                            target="_blank"
                            rel="noreferrer noopener"
                            className="inline-flex items-center gap-1 text-muted-foreground underline-offset-2 hover:underline"
                            dir="ltr"
                          >
                            {pullRequest.url}
                            <ExternalLinkIcon aria-hidden className="size-3" />
                          </a>
                          {pullRequest.state ? (
                            <span className="ms-1 text-muted-foreground">
                              ({pullRequest.state})
                            </span>
                          ) : null}
                        </li>
                      ) : (
                        <li
                          key={`${session.sessionId}:${pullRequest.state ?? "pull-request"}`}
                          className="text-xs text-muted-foreground"
                        >
                          {pullRequest.state ?? gt`Pull request`}
                        </li>
                      ),
                    )}
                  </ul>
                ) : null}
              </li>
            ))}
          </ul>
        )}

        {selected !== null ? (
          <div className="space-y-2 rounded-lg border border-border/60 px-3 py-3">
            <p className="text-sm">
              <T>
                Selected session <Var>{selected.title ?? selected.sessionId}</Var> (
                <Var>{selected.status}</Var>)
              </T>
            </p>
            <div className="grid gap-1.5">
              <Label htmlFor={`devin-cloud-message-${environmentId}`}>
                <T>Message to this session</T>
              </Label>
              <Textarea
                id={`devin-cloud-message-${environmentId}`}
                rows={2}
                value={message}
                disabled={readOnly || busy !== null}
                placeholder={gt`Ask for a change, or answer its question...`}
                onChange={(event) => setMessage(event.target.value)}
              />
            </div>
            <div className="flex flex-wrap gap-1.5">
              <Button
                size="xs"
                disabled={readOnly || !canSend || busy !== null || message.trim().length === 0}
                onClick={() => void runSendMessage()}
              >
                {busy === "message" ? <T>Sending...</T> : <T>Send message</T>}
              </Button>
              <Button
                size="xs"
                variant="destructive"
                disabled={readOnly || !canTerminate || busy !== null}
                onClick={() => void runTerminate()}
              >
                {busy === "terminate" ? <T>Terminating...</T> : <T>Terminate session</T>}
              </Button>
            </div>
          </div>
        ) : null}
      </div>

      <div className="space-y-3 px-3 py-3 sm:px-4">
        <h3 className="text-sm font-medium">
          <T>New cloud session</T>
        </h3>
        <div className="grid gap-1.5">
          <Label htmlFor={`devin-cloud-prompt-${environmentId}`}>
            <T>Prompt</T>
          </Label>
          <Textarea
            id={`devin-cloud-prompt-${environmentId}`}
            rows={3}
            value={prompt}
            disabled={readOnly || busy !== null}
            placeholder={gt`What should Devin do? Its result returns as a gated proposal.`}
            onChange={(event) => setPrompt(event.target.value)}
          />
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="grid gap-1.5">
            <Label htmlFor={`devin-cloud-title-${environmentId}`}>
              <T>Title (optional)</T>
            </Label>
            <Input
              id={`devin-cloud-title-${environmentId}`}
              value={title}
              disabled={readOnly || busy !== null}
              onChange={(event) => setTitle(event.target.value)}
            />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor={`devin-cloud-cwd-${environmentId}`}>
              <T>Repository folder on this environment (optional)</T>
            </Label>
            <Input
              id={`devin-cloud-cwd-${environmentId}`}
              dir="ltr"
              value={createCwd}
              disabled={readOnly || busy !== null}
              placeholder={gt`/path/to/repository`}
              onChange={(event) => setCreateCwd(event.target.value)}
              spellCheck={false}
            />
          </div>
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor={`devin-cloud-repos-${environmentId}`}>
            <T>Repositories for the session (optional, one per line)</T>
          </Label>
          <Textarea
            id={`devin-cloud-repos-${environmentId}`}
            rows={2}
            dir="ltr"
            value={repos}
            disabled={readOnly || busy !== null}
            placeholder={gt`owner/repo`}
            onChange={(event) => setRepos(event.target.value)}
            spellCheck={false}
          />
        </div>
        <Button
          size="xs"
          disabled={readOnly || !canCreate || busy !== null || prompt.trim().length === 0}
          onClick={() => void runCreate()}
        >
          {busy === "create" ? <T>Creating...</T> : <T>Create session</T>}
        </Button>
      </div>

      <div className="space-y-3 px-3 py-3 sm:px-4">
        <h3 className="text-sm font-medium">
          <T>SRP gate for the selected session</T>
        </h3>
        <p className="text-sm text-muted-foreground">
          <T>
            Evaluate the selected session's change against this repository's SRP declaration. A
            blocked verdict cannot be accepted; a clear one still waits for your explicit approval
            below.
          </T>
        </p>
        <div className="grid gap-1.5">
          <Label htmlFor={`devin-cloud-gate-cwd-${environmentId}`}>
            <T>Repository folder</T>
          </Label>
          <Input
            id={`devin-cloud-gate-cwd-${environmentId}`}
            dir="ltr"
            value={gateCwd}
            disabled={busy !== null}
            placeholder={gt`/path/to/repository`}
            onChange={(event) => {
              setGateCwd(event.target.value);
              resetGate();
            }}
            spellCheck={false}
          />
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor={`devin-cloud-gate-diff-${environmentId}`}>
            <T>Diff (optional)</T>
          </Label>
          <Textarea
            id={`devin-cloud-gate-diff-${environmentId}`}
            rows={4}
            dir="ltr"
            value={gateDiff}
            disabled={busy !== null}
            placeholder={gt`Paste the session's unified diff, or list its changed paths below.`}
            onChange={(event) => {
              setGateDiff(event.target.value);
              resetGate();
            }}
            spellCheck={false}
          />
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor={`devin-cloud-gate-paths-${environmentId}`}>
            <T>Changed paths (optional, one per line)</T>
          </Label>
          <Textarea
            id={`devin-cloud-gate-paths-${environmentId}`}
            rows={2}
            dir="ltr"
            value={gatePaths}
            disabled={busy !== null}
            placeholder={gt`src/example.ts`}
            onChange={(event) => {
              setGatePaths(event.target.value);
              resetGate();
            }}
            spellCheck={false}
          />
        </div>
        <Button
          size="xs"
          variant="secondary"
          disabled={!canGate || busy !== null || selected === null || gateCwd.trim().length === 0}
          onClick={() => void runGate()}
        >
          {busy === "gate" ? <T>Evaluating...</T> : <T>Evaluate SRP gate</T>}
        </Button>
        {selected === null ? (
          <p className="text-xs text-muted-foreground">
            <T>Select a session above first.</T>
          </p>
        ) : null}
        {verdict !== null ? (
          <div className="space-y-2 rounded-lg border border-border/60 px-3 py-3">
            <Badge variant={verdict.decision === "blocked" ? "error" : "warning"}>
              {verdict.decision === "blocked" ? (
                <T>Blocked by the SRP gate</T>
              ) : (
                <T>Awaiting human approval</T>
              )}
            </Badge>
            {verdict.changedPaths.length > 0 ? (
              <p className="text-xs text-muted-foreground" dir="auto">
                {gt`Changed paths: ${{ paths: verdict.changedPaths.join(", ") }}`}
              </p>
            ) : null}
            {verdict.pullRequestUrls.map((url) => (
              <p key={url} className="text-xs" dir="ltr">
                <a
                  href={url}
                  target="_blank"
                  rel="noreferrer noopener"
                  className="inline-flex items-center gap-1 text-muted-foreground underline-offset-2 hover:underline"
                >
                  {url}
                  <ExternalLinkIcon aria-hidden className="size-3" />
                </a>
              </p>
            ))}
            <ul className="m-0 list-disc space-y-1 ps-4">
              {verdict.reasons.map((reason) => (
                <li key={reason} className="text-xs text-muted-foreground" dir="auto">
                  {reason}
                </li>
              ))}
            </ul>
            {accepted ? (
              <p className="text-sm text-muted-foreground">
                <T>Accepted. The recorded decision is what the merge step consumes.</T>
              </p>
            ) : (
              <>
                <label className="flex items-start gap-2 text-sm">
                  <Checkbox
                    className="mt-0.5"
                    checked={approved}
                    disabled={readOnly || busy !== null || verdict.decision === "blocked"}
                    onCheckedChange={(checked) => setApproved(checked === true)}
                  />
                  <span>
                    <T>I approve accepting this cloud proposal.</T>
                  </span>
                </label>
                <Button
                  size="xs"
                  disabled={
                    !canAccept ||
                    !canAcceptDevinCloudProposal({
                      verdict,
                      approved,
                      busy: busy !== null,
                      readOnly,
                    })
                  }
                  onClick={() => void runAccept()}
                >
                  {busy === "accept" ? <T>Accepting...</T> : <T>Accept proposal</T>}
                </Button>
              </>
            )}
          </div>
        ) : null}
      </div>
      <div className="space-y-3 px-3 py-3 sm:px-4">
        <h3 className="text-sm font-medium">
          <T>Devin on your own hosts (SSH)</T>
        </h3>
        <p className="text-sm text-muted-foreground">
          <T>
            Runs the Devin CLI installed on a desktop or remote host over the system ssh, with that
            host's own login. Authentication is your ssh key or agent only: there is no password
            field, and T3 never reads the host's credentials. The result returns as a proposal
            judged by the SRP gate.
          </T>
        </p>
        {sshHosts.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            <T>No SSH hosts yet. Add one below.</T>
          </p>
        ) : (
          <ul className="m-0 list-none space-y-2 p-0">
            {sshHosts.map((host) => {
              const test = sshTestResults[host.id];
              return (
                <li
                  key={host.id}
                  className={cn(
                    "rounded-lg border border-border/60 px-3 py-2",
                    selectedSshHost?.id === host.id && "border-primary/60 bg-primary/5",
                  )}
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      size="xs"
                      variant="ghost"
                      aria-pressed={selectedSshHost?.id === host.id}
                      onClick={() => setSshHostId(host.id)}
                    >
                      <span className="max-w-72 truncate" dir="auto">
                        {host.label}
                      </span>
                    </Button>
                    <span className="text-xs text-muted-foreground" dir="ltr">
                      {host.user ? `${host.user}@` : ""}
                      {host.host}
                      {host.port ? `:${host.port}` : ""}
                    </span>
                    {test ? (
                      <Badge variant={test.ok ? "success" : "error"}>
                        {test.ok ? <T>Reachable</T> : <T>Unreachable</T>}
                      </Badge>
                    ) : null}
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={!canSshTest || sshBusy !== null}
                      onClick={() => void runTestHost(host)}
                    >
                      {sshBusy === `test:${host.id}` ? <T>Testing...</T> : <T>Test connection</T>}
                    </Button>
                    <Button
                      size="xs"
                      variant="ghost"
                      disabled={readOnly || sshBusy !== null}
                      onClick={() => {
                        setEditingHostId(host.id);
                        setHostForm(devinSshHostFormOf(host));
                      }}
                    >
                      <T>Edit</T>
                    </Button>
                    <Button
                      size="xs"
                      variant="ghost"
                      disabled={readOnly || sshBusy !== null}
                      onClick={() => void runDeleteHost(host)}
                    >
                      <T>Remove</T>
                    </Button>
                  </div>
                  {host.remoteCwd ? (
                    <p className="mt-1 text-xs text-muted-foreground" dir="ltr">
                      {host.remoteCwd}
                    </p>
                  ) : null}
                  {test ? (
                    <p className="mt-1 text-xs text-muted-foreground" dir="auto">
                      {test.detail}
                      {test.devinVersion ? ` (${test.devinVersion})` : ""}
                      {test.authStatus ? ` ${test.authStatus}` : ""}
                    </p>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}

        <div className="grid gap-3 sm:grid-cols-2">
          <div className="grid gap-1.5">
            <Label htmlFor={`devin-ssh-label-${environmentId}`}>
              <T>Host label</T>
            </Label>
            <Input
              id={`devin-ssh-label-${environmentId}`}
              value={hostForm.label}
              disabled={readOnly || sshBusy !== null}
              placeholder={gt`Desktop`}
              onChange={(event) => setHostForm({ ...hostForm, label: event.target.value })}
            />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor={`devin-ssh-host-${environmentId}`}>
              <T>Host or ssh alias</T>
            </Label>
            <Input
              id={`devin-ssh-host-${environmentId}`}
              dir="ltr"
              value={hostForm.host}
              disabled={readOnly || sshBusy !== null}
              placeholder={gt`desktop.local`}
              onChange={(event) => setHostForm({ ...hostForm, host: event.target.value })}
              spellCheck={false}
            />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor={`devin-ssh-user-${environmentId}`}>
              <T>User (optional)</T>
            </Label>
            <Input
              id={`devin-ssh-user-${environmentId}`}
              dir="ltr"
              value={hostForm.user}
              disabled={readOnly || sshBusy !== null}
              onChange={(event) => setHostForm({ ...hostForm, user: event.target.value })}
              spellCheck={false}
            />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor={`devin-ssh-port-${environmentId}`}>
              <T>Port (optional)</T>
            </Label>
            <Input
              id={`devin-ssh-port-${environmentId}`}
              dir="ltr"
              inputMode="numeric"
              value={hostForm.port}
              disabled={readOnly || sshBusy !== null}
              placeholder={gt`22`}
              onChange={(event) => setHostForm({ ...hostForm, port: event.target.value })}
              spellCheck={false}
            />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor={`devin-ssh-identity-${environmentId}`}>
              <T>Identity file (optional, path only)</T>
            </Label>
            <Input
              id={`devin-ssh-identity-${environmentId}`}
              dir="ltr"
              value={hostForm.identityFile}
              disabled={readOnly || sshBusy !== null}
              placeholder={gt`~/.ssh/id_ed25519`}
              onChange={(event) => setHostForm({ ...hostForm, identityFile: event.target.value })}
              spellCheck={false}
            />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor={`devin-ssh-remote-cwd-${environmentId}`}>
              <T>Remote folder (optional)</T>
            </Label>
            <Input
              id={`devin-ssh-remote-cwd-${environmentId}`}
              dir="ltr"
              value={hostForm.remoteCwd}
              disabled={readOnly || sshBusy !== null}
              placeholder={gt`/path/to/repository`}
              onChange={(event) => setHostForm({ ...hostForm, remoteCwd: event.target.value })}
              spellCheck={false}
            />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor={`devin-ssh-command-${environmentId}`}>
              <T>Devin command on the host (optional)</T>
            </Label>
            <Input
              id={`devin-ssh-command-${environmentId}`}
              dir="ltr"
              value={hostForm.devinCommand}
              disabled={readOnly || sshBusy !== null}
              placeholder={gt`devin`}
              onChange={(event) => setHostForm({ ...hostForm, devinCommand: event.target.value })}
              spellCheck={false}
            />
          </div>
        </div>
        <div className="flex flex-wrap gap-1.5">
          <Button
            size="xs"
            disabled={readOnly || sshBusy !== null}
            onClick={() => void runSaveHost()}
          >
            {sshBusy === "save-host" ? (
              <T>Saving...</T>
            ) : editingHostId === null ? (
              <T>Add host</T>
            ) : (
              <T>Save host</T>
            )}
          </Button>
          {editingHostId !== null ? (
            <Button
              size="xs"
              variant="ghost"
              disabled={sshBusy !== null}
              onClick={() => {
                setEditingHostId(null);
                setHostForm(emptyDevinSshHostForm);
              }}
            >
              <T>Cancel editing</T>
            </Button>
          ) : null}
        </div>
      </div>

      <div className="space-y-3 px-3 py-3 sm:px-4">
        <h3 className="text-sm font-medium">
          <T>New SSH session</T>
        </h3>
        <div className="grid gap-1.5">
          <Label htmlFor={`devin-ssh-prompt-${environmentId}`}>
            <T>Prompt for the selected host</T>
          </Label>
          <Textarea
            id={`devin-ssh-prompt-${environmentId}`}
            rows={3}
            value={sshPrompt}
            disabled={readOnly || sshBusy !== null}
            placeholder={gt`What should Devin do on that host? Its diff returns as a gated proposal.`}
            onChange={(event) => setSshPrompt(event.target.value)}
          />
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="grid gap-1.5">
            <Label htmlFor={`devin-ssh-local-cwd-${environmentId}`}>
              <T>Repository folder on this environment (for SRP)</T>
            </Label>
            <Input
              id={`devin-ssh-local-cwd-${environmentId}`}
              dir="ltr"
              value={sshLocalCwd}
              disabled={readOnly || sshBusy !== null}
              placeholder={gt`/path/to/repository`}
              onChange={(event) => {
                setSshLocalCwd(event.target.value);
                setSshGate(null);
                setSshApproved(false);
              }}
              spellCheck={false}
            />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor={`devin-ssh-session-remote-cwd-${environmentId}`}>
              <T>Remote folder override (optional)</T>
            </Label>
            <Input
              id={`devin-ssh-session-remote-cwd-${environmentId}`}
              dir="ltr"
              value={sshRemoteCwd}
              disabled={readOnly || sshBusy !== null}
              placeholder={selectedSshHost?.remoteCwd ?? gt`/path/to/repository`}
              onChange={(event) => setSshRemoteCwd(event.target.value)}
              spellCheck={false}
            />
          </div>
        </div>
        <Button
          size="xs"
          disabled={
            readOnly ||
            !canSshStart ||
            sshBusy !== null ||
            selectedSshHost === null ||
            sshPrompt.trim().length === 0
          }
          onClick={() => void runStartSshSession()}
        >
          {sshBusy === "start" ? <T>Starting...</T> : <T>Start session</T>}
        </Button>
        {selectedSshHost === null ? (
          <p className="text-xs text-muted-foreground">
            <T>Add an SSH host above first.</T>
          </p>
        ) : null}

        {sshSessions.length > 0 ? (
          <ul className="m-0 list-none space-y-2 p-0">
            {sshSessions.map((session) => (
              <li
                key={session.sessionId}
                className={cn(
                  "rounded-lg border border-border/60 px-3 py-2",
                  session.sessionId === selectedSshId && "border-primary/60 bg-primary/5",
                )}
              >
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    size="xs"
                    variant="ghost"
                    aria-pressed={session.sessionId === selectedSshId}
                    onClick={() => {
                      setSelectedSshId(session.sessionId);
                      setSshGate(null);
                      setSshApproved(false);
                    }}
                  >
                    <span className="max-w-72 truncate" dir="ltr">
                      {session.sessionId}
                    </span>
                  </Button>
                  <Badge variant="secondary">{session.status}</Badge>
                  {session.remoteCwd ? (
                    <span className="text-xs text-muted-foreground" dir="ltr">
                      {session.remoteCwd}
                    </span>
                  ) : null}
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={sshBusy !== null}
                    onClick={() => void runRefreshSshSession(session.sessionId)}
                  >
                    <T>Refresh</T>
                  </Button>
                  {session.status === "running" ? (
                    <Button
                      size="xs"
                      variant="destructive"
                      disabled={readOnly || !canSshTerminate || sshBusy !== null}
                      onClick={() => void runTerminateSshSession(session)}
                    >
                      {sshBusy === "terminate" ? <T>Terminating...</T> : <T>Terminate session</T>}
                    </Button>
                  ) : null}
                </div>
                {session.error ? (
                  <p role="alert" className="mt-1 text-xs text-destructive" dir="auto">
                    {session.error}
                  </p>
                ) : null}
                {session.output ? (
                  <pre
                    className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap rounded-md bg-muted/50 px-2 py-1.5 text-xs"
                    dir="auto"
                  >
                    {session.output}
                  </pre>
                ) : null}
              </li>
            ))}
          </ul>
        ) : null}
      </div>

      <div className="space-y-3 px-3 py-3 sm:px-4">
        <h3 className="text-sm font-medium">
          <T>SRP gate for the selected SSH session</T>
        </h3>
        <p className="text-sm text-muted-foreground">
          <T>
            Fetches the remote diff and judges it against the repository folder above. A blocked
            verdict cannot be accepted; a clear one still waits for your explicit approval.
          </T>
        </p>
        <Button
          size="xs"
          variant="secondary"
          disabled={
            !canSshGate ||
            sshBusy !== null ||
            selectedSshSession === null ||
            sshLocalCwd.trim().length === 0
          }
          onClick={() => void runSshGate(false)}
        >
          {sshBusy === "ssh-gate" ? <T>Evaluating...</T> : <T>Fetch diff and evaluate SRP gate</T>}
        </Button>
        {selectedSshSession === null ? (
          <p className="text-xs text-muted-foreground">
            <T>Start or select an SSH session above first.</T>
          </p>
        ) : null}
        {sshGate !== null ? (
          <div className="space-y-2 rounded-lg border border-border/60 px-3 py-3">
            <Badge variant={sshGate.verdict.decision === "blocked" ? "error" : "warning"}>
              {sshGate.verdict.decision === "blocked" ? (
                <T>Blocked by the SRP gate</T>
              ) : (
                <T>Awaiting human approval</T>
              )}
            </Badge>
            {sshGate.verdict.changedPaths.length > 0 ? (
              <p className="text-xs text-muted-foreground" dir="auto">
                {gt`Changed paths: ${{ paths: sshGate.verdict.changedPaths.join(", ") }}`}
              </p>
            ) : null}
            <ul className="m-0 list-disc space-y-1 ps-4">
              {sshGate.verdict.reasons.map((reason) => (
                <li key={reason} className="text-xs text-muted-foreground" dir="auto">
                  {reason}
                </li>
              ))}
            </ul>
            {sshGate.diff ? (
              <pre
                className="max-h-80 overflow-auto whitespace-pre-wrap rounded-md bg-muted/50 px-2 py-1.5 text-xs"
                dir="ltr"
              >
                {sshGate.diff}
              </pre>
            ) : null}
            {sshGate.diffTruncated ? (
              <p className="text-xs text-muted-foreground">
                <T>The diff shown is truncated; the gate judged the full fetched diff.</T>
              </p>
            ) : null}
            {sshGate.accepted ? (
              <p className="text-sm text-muted-foreground">
                <T>Accepted. The recorded decision is what the merge step consumes.</T>
              </p>
            ) : (
              <>
                <label className="flex items-start gap-2 text-sm">
                  <Checkbox
                    className="mt-0.5"
                    checked={sshApproved}
                    disabled={
                      readOnly || sshBusy !== null || sshGate.verdict.decision === "blocked"
                    }
                    onCheckedChange={(checked) => setSshApproved(checked === true)}
                  />
                  <span>
                    <T>I approve accepting this SSH proposal.</T>
                  </span>
                </label>
                <Button
                  size="xs"
                  disabled={
                    !canSshGate ||
                    !canAcceptDevinCloudProposal({
                      verdict: sshGate.verdict,
                      approved: sshApproved,
                      busy: sshBusy !== null,
                      readOnly,
                    })
                  }
                  onClick={() => void runSshGate(true)}
                >
                  {sshBusy === "ssh-accept" ? <T>Accepting...</T> : <T>Accept proposal</T>}
                </Button>
              </>
            )}
          </div>
        ) : null}
      </div>
    </SettingsSection>
  );
}
