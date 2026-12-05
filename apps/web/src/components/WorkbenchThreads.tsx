import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSettingsWriteScope,
  resolveProjectProviderInstanceEnabled,
  type AcpRegistrySession,
  type ProviderInstanceId,
  type ScopedProjectRef,
  type WorkbenchWorkspace,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { useEffect, useState } from "react";
import { useEnvironment, useEnvironmentProviders } from "../state/environments";
import { useClientSettings } from "../hooks/useSettings";
import { formatDateTimeTimestamp } from "../timestampFormat";
import { serverEnvironment } from "../state/server";
import { useEnvironmentScope } from "../state/session";
import { useAtomCommand } from "../state/use-atom-command";
import { SettingsRow } from "./settings/settingsLayout";
import { Button } from "./ui/button";
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "./ui/dialog";
import { DiscoveryList, DiscoveryListRow } from "./ui/discovery-list";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "./ui/select";

export function ProjectWorkbenchSettings({
  environmentId,
  projectId,
  label,
}: ScopedProjectRef & { label: string }) {
  const gt = useGT();
  const settings = useEnvironment(environmentId)?.serverConfig?.settings;
  const binding = settings?.projectWorkbenchWorkspaces?.[projectId];
  const providers =
    useEnvironmentProviders()
      .get(environmentId)
      ?.filter(
        (provider) =>
          settings &&
          resolveProjectProviderInstanceEnabled(settings, projectId, provider.instanceId) &&
          provider.nativeSessions?.canList &&
          provider.nativeSessions.canLoad,
      ) ?? [];
  const [instanceId, setInstanceId] = useState<ProviderInstanceId | null>(null);
  const [workspaceId, setWorkspaceId] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const canWrite = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const canRead = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const update = useAtomCommand(serverEnvironment.updateSettings, "Workbench project association");
  const list = useAtomCommand(
    serverEnvironment.listAcpRegistrySessions,
    "Identify Workbench workspace",
  );
  async function identify(id: ProviderInstanceId | null) {
    setInstanceId(id);
    setWorkspaceId(null);
    if (!id) return;
    setSaving(true);
    const result = await list({ environmentId, input: { instanceId: id, projectId } });
    setSaving(false);
    if (result._tag !== "Success") {
      setInstanceId(null);
      return;
    }
    const rows = result.value.sessions;
    const discovered = rows[0]?.workbench?.workspaceId;
    if (discovered && rows.every((row) => row.workbench?.workspaceId === discovered)) {
      setWorkspaceId(discovered);
    }
  }
  async function save(next: WorkbenchWorkspace | null) {
    if (!canWrite || saving) return;
    setSaving(true);
    const result = await update({
      environmentId,
      input: {
        patch: {
          projectWorkbenchWorkspaces: { [projectId]: next },
        },
      },
    });
    setSaving(false);
    if (result._tag === "Success") {
      setInstanceId(null);
      setWorkspaceId(null);
    }
  }
  if (!binding && !providers.length) return null;
  return (
    <SettingsRow
      title={gt`Workbench threads for ${{ project: label }}`}
      description={gt`Imported history is readable by authorized clients of this T3 environment.`}
    >
      {binding ? (
        <div className="flex flex-wrap items-center gap-2">
          <span>
            {binding.workspaceId} · {binding.instanceId}
          </span>
          <Button
            size="sm"
            disabled={!canRead || !providers.some((p) => p.instanceId === binding.instanceId)}
            onClick={() => setOpen(true)}
          >{gt`Open Workbench thread…`}</Button>
          <Button
            size="sm"
            variant="ghost-muted"
            disabled={!canWrite || saving}
            onClick={() => void save(null)}
          >{gt`Disconnect workspace`}</Button>
          {open && (
            <WorkbenchThreadPicker
              key={`${binding.instanceId}:${binding.workspaceId}`}
              environmentId={environmentId}
              projectId={projectId}
              binding={binding}
              onClose={() => setOpen(false)}
            />
          )}
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <Select
            value={instanceId}
            disabled={!canRead || !canWrite || saving}
            onValueChange={(id) => void identify(id)}
          >
            <SelectTrigger aria-label={gt`Concord provider instance`}>
              <SelectValue placeholder={gt`Choose Concord provider`} />
            </SelectTrigger>
            <SelectPopup>
              {providers.map((p) => (
                <SelectItem key={p.instanceId} value={p.instanceId}>
                  {p.displayName ?? p.instanceId} ({p.instanceId})
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
          {instanceId && (
            <span role="status">
              {workspaceId ??
                (saving
                  ? gt`Loading`
                  : gt`No Workbench workspace identified. Check the provider and try again after a thread exists.`)}
            </span>
          )}
          {instanceId && !workspaceId && !saving && (
            <Button
              size="sm"
              disabled={!canRead || !canWrite}
              onClick={() => void identify(instanceId)}
            >{gt`Retry`}</Button>
          )}
          <Button
            size="sm"
            disabled={
              !canWrite ||
              saving ||
              !providers.some((p) => p.instanceId === instanceId) ||
              !workspaceId
            }
            onClick={() => instanceId && workspaceId && void save({ instanceId, workspaceId })}
          >{gt`Connect workspace`}</Button>
        </div>
      )}
    </SettingsRow>
  );
}

export function WorkbenchThreadPicker({
  environmentId,
  projectId,
  binding,
  onClose,
}: ScopedProjectRef & {
  binding: WorkbenchWorkspace;
  onClose: () => void;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const timestampFormat = useClientSettings((s) => s.timestampFormat);
  const canRead = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const list = useAtomCommand(serverEnvironment.listAcpRegistrySessions, "Workbench session list");
  const importThread = useAtomCommand(
    serverEnvironment.importAcpRegistrySession,
    "Workbench thread import",
  );
  const [attempt, setAttempt] = useState(0);
  const [sessions, setSessions] = useState<readonly AcpRegistrySession[] | "failed" | null>(null);
  const [importing, setImporting] = useState(false);
  const { instanceId, workspaceId } = binding;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Synchronize the open picker with the current authorized ACP session list.
  useEffect(() => {
    if (!canRead) return;
    let active = true;
    void list({ environmentId, input: { projectId, instanceId } }).then((result) => {
      if (!active) return;
      setSessions(result._tag === "Success" ? result.value.sessions : "failed");
    });
    return () => {
      active = false;
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- Retry reloads the same workspace after a failed list.
  }, [environmentId, projectId, instanceId, list, attempt, canRead]);

  async function open(session: AcpRegistrySession) {
    if (!canOperate || importing) return;
    setImporting(true);
    const result = await importThread({
      environmentId,
      input: {
        projectId,
        instanceId,
        sessionId: session.sessionId,
        title: session.title,
        updatedAt: session.updatedAt,
      },
    });
    setImporting(false);
    if (result._tag === "Success") {
      onClose();
      void navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId, threadId: result.value.threadId },
      });
    }
  }
  const rows =
    sessions !== null && sessions !== "failed"
      ? sessions
          .filter((s) => s.workbench?.workspaceId === workspaceId)
          .toSorted(
            (a, b) =>
              Date.parse(b.updatedAt ?? "") - Date.parse(a.updatedAt ?? "") ||
              a.sessionId.localeCompare(b.sessionId),
          )
      : [];
  return (
    <Dialog
      open
      onOpenChange={(value) => {
        if (!value && !importing) onClose();
      }}
    >
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>{gt`Open Workbench thread…`}</DialogTitle>
          <DialogDescription>
            {workspaceId} · {instanceId}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {!canRead ? (
            gt`This connection cannot list threads.`
          ) : sessions === null ? (
            gt`Loading`
          ) : sessions === "failed" ? (
            <Button
              onClick={() => {
                setSessions(null);
                setAttempt(attempt + 1);
              }}
            >{gt`Retry`}</Button>
          ) : sessions.length > 0 && !rows.length ? (
            gt`The provider no longer lists this workspace. Check the project connection.`
          ) : rows.length === 0 ? (
            gt`No recent threads in this workspace.`
          ) : (
            <DiscoveryList>
              {rows.map((session) => (
                <DiscoveryListRow
                  key={session.sessionId}
                  icon={null}
                  disabled={!canOperate || importing}
                  onClick={() => void open(session)}
                  title={session.title ?? session.sessionId}
                  description={
                    <>
                      #{session.workbench?.threadNumber} ·{" "}
                      {session.workbench?.creator ?? gt`Unknown creator`} ·{" "}
                      {session.updatedAt
                        ? formatDateTimeTimestamp(session.updatedAt, timestampFormat)
                        : gt`Unknown activity`}
                    </>
                  }
                />
              ))}
            </DiscoveryList>
          )}
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}
