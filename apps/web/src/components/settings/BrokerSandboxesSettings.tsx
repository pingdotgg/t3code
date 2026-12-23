import { useAtomValue } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { CommandId, type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  type BrokerSandboxResource,
  type BrokerSandboxExecResult,
} from "@t3tools/contracts/brokerSandbox";
import { T, useGT, useMessages, Var, plural, part } from "gt-react";
import {
  BoxIcon,
  CheckCircle2Icon,
  CircleDashedIcon,
  ClockAlertIcon,
  HelpCircleIcon,
  PauseIcon,
  PlusIcon,
  RefreshCwIcon,
  SquareIcon,
  TerminalIcon,
  Trash2Icon,
} from "lucide-react";
import { useState } from "react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { useClientSettings } from "../../hooks/useSettings";
import { randomUUID } from "../../lib/utils";
import type { EnvironmentPresentation } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { sandboxEnvironment } from "../../state/sandboxes";
import { useEnvironmentScope, useEnvironmentScopeDenied } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatDateTimeTimestamp } from "../../timestampFormat";
import {
  AlertDialog,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Spinner } from "../ui/spinner";
import { Textarea } from "../ui/textarea";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { SandboxConversationAction } from "./SandboxConversationAction";

export function EnvironmentBrokerSandboxSummary({
  environment,
}: {
  environment: EnvironmentPresentation;
}) {
  const gt = useGT();
  const messages = useMessages();
  const canRead = useEnvironmentScope(environment.environmentId, AuthOrchestrationReadScope);
  const nowMinute = useNowMinute();
  const supported = environment.serverConfig?.environment.capabilities.brokerSandboxes === true;
  const connected = environment.connection.phase === "connected";
  const query = useEnvironmentQuery(
    connected && supported && canRead
      ? sandboxEnvironment.resources({ environmentId: environment.environmentId, input: {} })
      : null,
    messages,
  );
  if (!connected || !supported || !canRead) return null;
  const data = query.error === null ? query.data : null;
  if (data === null && query.error === null) return null;
  if (data !== null && !data.configured && data.resources.length === 0) return null;
  const resources = data?.resources.filter((resource) => resource.state !== "stopped") ?? [];
  const count = resources.length;
  const now = Date.parse(`${nowMinute}Z`);
  const running = resources.filter(
    (resource) =>
      resource.state === "running" &&
      resource.observedAtMs !== null &&
      (resource.deadlineMs === null || resource.deadlineMs > now),
  ).length;
  const unknown = resources.filter((resource) => resource.state === "unknown").length;
  return (
    <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 pt-1 text-xs text-muted-foreground">
      <BoxIcon className="size-3 shrink-0" aria-hidden />
      <Link
        to="/settings/sandboxes"
        hash={`broker-sandboxes-${environment.environmentId}`}
        className="underline underline-offset-2 hover:text-foreground"
      >
        {query.error !== null
          ? gt`E2B status unavailable`
          : gt`${plural({ count }, { one: part`${{ count }} E2B sandbox`, other: part`${{ count }} E2B sandboxes` })}`}
      </Link>
      {data !== null ? (
        <>
          <span aria-hidden>·</span>
          <span>{gt`${{ count: running }} running at last check`}</span>
          {unknown > 0 ? (
            <>
              <span aria-hidden>·</span>
              <span>{gt`${{ count: unknown }} with unknown status`}</span>
            </>
          ) : null}
        </>
      ) : null}
    </div>
  );
}

export function BrokerSandboxesSettings({ environment }: { environment: EnvironmentPresentation }) {
  if (environment.serverConfig?.environment.capabilities.brokerSandboxes !== true) return null;
  return <EnvironmentBrokerSandboxes environment={environment} />;
}

function EnvironmentBrokerSandboxes({ environment }: { environment: EnvironmentPresentation }) {
  const gt = useGT();
  const messages = useMessages();
  const canRead = useEnvironmentScope(environment.environmentId, AuthOrchestrationReadScope);
  const denied = useEnvironmentScopeDenied(environment.environmentId, AuthOrchestrationReadScope);
  const connected = environment.connection.phase === "connected";
  const canCreate = useAtomValue(
    sandboxEnvironment.create.permissionAtom(environment.environmentId),
  );
  const query = useEnvironmentQuery(
    connected && canRead
      ? sandboxEnvironment.resources({ environmentId: environment.environmentId, input: {} })
      : null,
    messages,
  );
  const [creating, setCreating] = useState(false);
  const data = query.error === null ? query.data : null;
  return (
    <>
      <SettingsSection
        id={`broker-sandboxes-${environment.environmentId}`}
        title={gt`E2B sandboxes managed by ${{ environment: environment.label }}`}
        icon={<BoxIcon className="size-4" aria-hidden />}
        headerAction={
          connected && canRead ? (
            <div className="flex items-center gap-1">
              <Button
                size="xs"
                variant="ghost-muted"
                disabled={query.isPending}
                onClick={query.refresh}
              >
                {query.isPending ? (
                  <Spinner size="sm" />
                ) : (
                  <RefreshCwIcon className="size-3" aria-hidden />
                )}
                <T>Refresh</T>
              </Button>
              {canCreate && data?.configured === true ? (
                <Button size="xs" onClick={() => setCreating(true)}>
                  <PlusIcon className="size-3" aria-hidden />
                  <T>Create sandbox</T>
                </Button>
              ) : null}
            </div>
          ) : null
        }
      >
        {!connected ? (
          <SettingsRow
            title={gt`Environment offline`}
            description={gt`Connect this environment to view its sandboxes.`}
          />
        ) : denied ? (
          <SettingsRow
            title={gt`Permission required`}
            description={gt`This connection needs permission to view threads to read sandbox resources.`}
          />
        ) : !canRead ? (
          <SettingsRow title={gt`Checking access…`} />
        ) : query.error !== null ? (
          <SettingsRow title={gt`Could not load sandboxes`} description={query.error} />
        ) : data === null ? (
          <SettingsRow title={gt`Loading sandboxes…`} />
        ) : (
          <>
            {!data.configured ? (
              <SettingsRow
                title={gt`E2B is not configured on this environment`}
                description={gt`Configure a sandbox connection on the managing environment to create resources.`}
              />
            ) : null}
            {data.resources.length === 0 ? (
              <SettingsRow
                title={gt`No E2B sandboxes yet`}
                description={
                  canCreate && data.configured
                    ? gt`Create a sandbox to run commands in an isolated workspace.`
                    : gt`Sandbox resources created through this environment appear here.`
                }
              />
            ) : (
              data.resources.map((resource) => (
                <BrokerSandboxRow
                  key={resource.id}
                  environmentId={environment.environmentId}
                  resource={resource}
                  conversationConfigured={data.conversationConfigured === true}
                />
              ))
            )}
            <p className="px-4 py-3 text-xs text-muted-foreground">
              {data.conversationConfigured === true ? (
                <T>
                  Conversations share this sandbox’s files and lifetime. State is checked on
                  refresh; the execution host is not reported.
                </T>
              ) : (
                <T>
                  Creating a sandbox does not start a coding thread. State is checked on refresh;
                  the execution host is not reported.
                </T>
              )}
            </p>
          </>
        )}
      </SettingsSection>
      {creating && canCreate ? (
        <CreateSandboxDialog
          environmentId={environment.environmentId}
          environmentLabel={environment.label}
          onClose={() => setCreating(false)}
        />
      ) : null}
    </>
  );
}

function BrokerSandboxRow({
  environmentId,
  resource,
  conversationConfigured,
}: {
  environmentId: EnvironmentId;
  resource: BrokerSandboxResource;
  conversationConfigured: boolean;
}) {
  const gt = useGT();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const canRemove = useAtomValue(sandboxEnvironment.remove.permissionAtom(environmentId));
  const canExec = useAtomValue(sandboxEnvironment.exec.permissionAtom(environmentId));
  const [dialog, setDialog] = useState<"delete" | "exec" | null>(null);
  const states = {
    creating: { label: gt`Creating`, Icon: CircleDashedIcon, variant: "info" },
    running: { label: gt`Running`, Icon: CheckCircle2Icon, variant: "success" },
    paused: { label: gt`Paused`, Icon: PauseIcon, variant: "secondary" },
    stopping: { label: gt`Stopping`, Icon: SquareIcon, variant: "warning" },
    stopped: { label: gt`Stopped`, Icon: SquareIcon, variant: "secondary" },
    unknown: { label: gt`Unknown`, Icon: HelpCircleIcon, variant: "warning" },
  } as const;
  const state = states[resource.state];
  const deadline = resource.deadlineMs === null ? null : new Date(resource.deadlineMs);
  const deadlineIso =
    deadline !== null && Number.isFinite(deadline.getTime()) ? deadline.toISOString() : null;
  const nowMinute = useNowMinute();
  const expired = deadline !== null && deadline.getTime() <= Date.parse(`${nowMinute}Z`);
  const displayedState =
    expired && resource.state === "running"
      ? { label: <T>Lease deadline passed</T>, Icon: ClockAlertIcon, variant: "warning" as const }
      : state;
  const observed = resource.observedAtMs === null ? null : new Date(resource.observedAtMs);
  const observedIso =
    observed !== null && Number.isFinite(observed.getTime()) ? observed.toISOString() : null;
  return (
    <>
      <SettingsRow
        title={resource.name}
        description={
          <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span>
              <T>Execution host: Not reported</T>
            </span>
          </span>
        }
        status={
          <span className="flex flex-wrap items-center gap-3">
            <Badge variant={displayedState.variant}>
              <displayedState.Icon aria-hidden />
              {displayedState.label}
            </Badge>
            {expired && resource.state !== "stopped" && resource.state !== "running" ? (
              <span className="inline-flex items-center gap-1.5 text-warning-foreground">
                <ClockAlertIcon className="size-3.5" aria-hidden />
                <T>Lease deadline passed</T>
              </span>
            ) : null}
            {observedIso !== null ? (
              <span>
                <T>
                  Last observed:{" "}
                  <Var>
                    <time dateTime={observedIso}>
                      {formatDateTimeTimestamp(observedIso, timestampFormat)}
                    </time>
                  </Var>
                </T>
              </span>
            ) : null}
          </span>
        }
        control={
          <div className="flex flex-wrap items-center gap-1">
            {conversationConfigured || resource.conversationCount > 0 ? (
              <SandboxConversationAction
                environmentId={environmentId}
                resource={resource}
                configured={conversationConfigured}
                expired={expired}
              />
            ) : null}
            {canExec ? (
              <Button
                size="xs"
                variant="outline"
                disabled={resource.state !== "running" || expired}
                onClick={() => setDialog("exec")}
              >
                <TerminalIcon className="size-3" aria-hidden />
                <T>Run command</T>
              </Button>
            ) : null}
            {canRemove && resource.state !== "stopped" ? (
              <Button
                size="xs"
                variant="destructive-outline"
                disabled={resource.state === "stopping"}
                onClick={() => setDialog("delete")}
              >
                <Trash2Icon className="size-3" aria-hidden />
                <T>Delete</T>
              </Button>
            ) : null}
          </div>
        }
      >
        {deadlineIso !== null ? (
          <p className="py-2 text-xs text-muted-foreground">
            <T>
              Lease deadline:{" "}
              <Var>
                <time dateTime={deadlineIso}>
                  {formatDateTimeTimestamp(deadlineIso, timestampFormat)}
                </time>
              </Var>
            </T>
          </p>
        ) : null}
      </SettingsRow>
      {dialog === "delete" && canRemove ? (
        <DeleteSandboxDialog
          environmentId={environmentId}
          resource={resource}
          onClose={() => setDialog(null)}
        />
      ) : null}
      {dialog === "exec" && canExec ? (
        <SandboxCommandDialog
          environmentId={environmentId}
          resource={resource}
          onClose={() => setDialog(null)}
        />
      ) : null}
    </>
  );
}

function CreateSandboxDialog({
  environmentId,
  environmentLabel,
  onClose,
}: {
  environmentId: EnvironmentId;
  environmentLabel: string;
  onClose: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const create = useAtomCommand(sandboxEnvironment.create, { reportFailure: false });
  const [name, setName] = useState("");
  const [minutes, setMinutes] = useState("15");
  const [requestId, setRequestId] = useState(() => CommandId.make(randomUUID()));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const lifetime = Number(minutes);
  const valid =
    name.trim().length > 0 &&
    name.trim().length <= 128 &&
    Number.isInteger(lifetime) &&
    lifetime >= 1 &&
    lifetime <= 60;
  const submit = async () => {
    if (busy || !valid) return;
    setBusy(true);
    setError(null);
    const result = await create({
      environmentId,
      input: { requestId, name: name.trim(), timeoutMs: lifetime * 60_000 },
    });
    setBusy(false);
    if (result._tag === "Success") onClose();
    else if (!isAtomCommandInterrupted(result))
      setError(
        errorDisplayMessage(squashAtomCommandFailure(result), messages) ??
          gt`Could not create the sandbox.`,
      );
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>
            <T>Create E2B sandbox</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              Managed through <Var>{environmentLabel}</Var>. The sandbox has its own temporary
              filesystem.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id="create-broker-sandbox"
            className="grid gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              void submit();
            }}
          >
            <div className="grid gap-1.5">
              <Label htmlFor="broker-sandbox-name">
                <T>Name</T>
              </Label>
              <Input
                id="broker-sandbox-name"
                value={name}
                maxLength={128}
                autoFocus
                disabled={busy}
                onChange={(event) => {
                  setName(event.target.value);
                  setRequestId(CommandId.make(randomUUID()));
                }}
              />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="broker-sandbox-lifetime">
                <T>Lifetime (minutes)</T>
              </Label>
              <Input
                id="broker-sandbox-lifetime"
                type="number"
                min={1}
                max={60}
                step={1}
                value={minutes}
                disabled={busy}
                onChange={(event) => {
                  setMinutes(event.target.value);
                  setRequestId(CommandId.make(randomUUID()));
                }}
              />
            </div>
            {error !== null ? (
              <p role="alert" className="text-xs text-destructive-foreground">
                {error}
              </p>
            ) : null}
          </form>
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={onClose}>
            <T>Cancel</T>
          </Button>
          <Button type="submit" form="create-broker-sandbox" disabled={busy || !valid}>
            {busy ? <Spinner size="sm" /> : <PlusIcon className="size-3" aria-hidden />}
            <T>Create sandbox</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function DeleteSandboxDialog({
  environmentId,
  resource,
  onClose,
}: {
  environmentId: EnvironmentId;
  resource: BrokerSandboxResource;
  onClose: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const remove = useAtomCommand(sandboxEnvironment.remove, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const confirm = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    const result = await remove({ environmentId, input: { id: resource.id } });
    setBusy(false);
    if (result._tag === "Success") onClose();
    else if (!isAtomCommandInterrupted(result))
      setError(
        errorDisplayMessage(squashAtomCommandFailure(result), messages) ??
          gt`Could not delete the sandbox.`,
      );
  };
  return (
    <AlertDialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>
            <T>Delete sandbox?</T>
          </AlertDialogTitle>
          <AlertDialogDescription>
            <T>
              <Var>{resource.name}</Var> and its filesystem will be removed. This cannot be undone.
            </T>
          </AlertDialogDescription>
          {resource.conversationCount > 0 ? (
            <AlertDialogDescription>
              {gt`Attached conversations: ${{ count: resource.conversationCount }}.`}{" "}
              <T>
                Conversation history is kept. Stop all active turns before deleting the shared
                sandbox and its files.
              </T>
            </AlertDialogDescription>
          ) : null}
        </AlertDialogHeader>
        {error !== null ? (
          <p role="alert" className="px-4 text-xs text-destructive-foreground">
            {error}
          </p>
        ) : null}
        <AlertDialogFooter>
          <Button variant="outline" disabled={busy} onClick={onClose}>
            <T>Cancel</T>
          </Button>
          <Button variant="destructive" disabled={busy} onClick={() => void confirm()}>
            {busy ? <Spinner size="sm" /> : null}
            <T>Delete sandbox</T>
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}

function SandboxCommandDialog({
  environmentId,
  resource,
  onClose,
}: {
  environmentId: EnvironmentId;
  resource: BrokerSandboxResource;
  onClose: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const exec = useAtomCommand(sandboxEnvironment.exec, { reportFailure: false });
  const [command, setCommand] = useState("uname -a");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [output, setOutput] = useState<BrokerSandboxExecResult | null>(null);
  const run = async () => {
    if (busy || command.trim().length === 0 || command.length > 4096 || command.includes("\0"))
      return;
    setBusy(true);
    setError(null);
    setOutput(null);
    const result = await exec({ environmentId, input: { id: resource.id, command } });
    setBusy(false);
    if (result._tag === "Success") setOutput(result.value);
    else if (!isAtomCommandInterrupted(result))
      setError(
        errorDisplayMessage(squashAtomCommandFailure(result), messages) ??
          gt`Could not run the command.`,
      );
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogPopup className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>
            <T>
              Run command in <Var>{resource.name}</Var>
            </T>
          </DialogTitle>
          <DialogDescription>
            <T>
              Runs inside the sandbox with a 20-second limit. Standard output and errors are capped
              at 16 KiB each.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id="exec-broker-sandbox"
            className="grid gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              void run();
            }}
          >
            <div className="grid gap-1.5">
              <Label htmlFor="broker-sandbox-command">
                <T>Command</T>
              </Label>
              <Textarea
                id="broker-sandbox-command"
                rows={3}
                value={command}
                maxLength={4096}
                disabled={busy}
                onChange={(event) => setCommand(event.target.value)}
              />
            </div>
            {error !== null ? (
              <p role="alert" className="text-xs text-destructive-foreground">
                {error}
              </p>
            ) : null}
            {output !== null ? (
              <div className="grid gap-3" aria-live="polite">
                <p className="text-xs text-muted-foreground">
                  {output.exitCode === null
                    ? gt`No exit code reported`
                    : gt`Exit code: ${{ code: output.exitCode }}`}
                </p>
                {output.stdout ? (
                  <div className="grid gap-1">
                    <span className="text-xs font-medium">
                      <T>Standard output</T>
                    </span>
                    <pre
                      tabIndex={0}
                      className="max-h-64 overflow-auto whitespace-pre-wrap break-all rounded-lg border border-border/60 bg-muted/30 p-3 text-xs"
                    >
                      {output.stdout}
                    </pre>
                  </div>
                ) : null}
                {output.stderr ? (
                  <div className="grid gap-1">
                    <span className="text-xs font-medium">
                      <T>Standard error</T>
                    </span>
                    <pre
                      tabIndex={0}
                      className="max-h-64 overflow-auto whitespace-pre-wrap break-all rounded-lg border border-border/60 bg-muted/30 p-3 text-xs"
                    >
                      {output.stderr}
                    </pre>
                  </div>
                ) : null}
                {output.truncated ? (
                  <p className="text-xs text-warning-foreground">
                    <T>Output was truncated.</T>
                  </p>
                ) : null}
              </div>
            ) : null}
          </form>
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={onClose}>
            <T>Close</T>
          </Button>
          <Button
            type="submit"
            form="exec-broker-sandbox"
            disabled={busy || !command.trim() || command.includes("\0")}
          >
            {busy ? <Spinner size="sm" /> : <TerminalIcon className="size-3" aria-hidden />}
            <T>Run command</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
