import { useAtomValue } from "@effect/atom-react";
import {
  AuthFilesystemReadScope,
  decodeCloudEnv,
  serializeCloudEnv,
  type CloudEnvApply,
  type CloudEnvSnapshot,
  type CloudProjectEnvSpec,
} from "@t3tools/contracts";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { useGT, useMessages } from "gt-react";
import { useState, type ReactNode } from "react";
import { readLocalApi } from "~/localApi";
import type { SidebarProjectGroupMember } from "~/sidebarProjectGrouping";
import { projectContextEnvironment } from "~/state/projectContext";
import { useEnvironmentQuery } from "~/state/query";
import { useEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { CloudIcon } from "lucide-react";
import {
  Dialog,
  DialogTrigger,
  DialogPopup,
  DialogHeader,
  DialogTitle,
  DialogPanel,
} from "../ui/dialog";
import { CloudEnvForm } from "./CloudEnvForm";
import { SettingsRow, SettingsSection } from "./settingsLayout";

function starter(member: SidebarProjectGroupMember) {
  const identity = member.repositoryIdentity;
  const url =
    identity?.origin?.remoteUrl?.replace(/^git@github\.com:/, "https://github.com/") ??
    identity?.webUrl;
  return {
    projectSlug: member.title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 63),
    displayName: member.title,
    repositories: [
      {
        url:
          url && /^https:\/\/github\.com\/[\w-]+\/[\w.-]+$/.test(url) ? url : "https://github.com/",
      },
    ],
    runtime: {
      baseImage: "node:24-bookworm",
      aptPackages: [],
      npmPackages: [],
      pythonPackages: [],
      setupCommands: [],
      envVarNames: [],
    },
    persistence: { workspace: "named-volume" },
  } satisfies CloudProjectEnvSpec;
}
function validated(draft: CloudProjectEnvSpec) {
  try {
    return decodeCloudEnv(draft);
  } catch {
    return null;
  }
}

export function CloudEnvEditor({
  snapshot,
  initial,
  canEdit,
  onApply,
  onNotify,
  refresh,
}: {
  snapshot: CloudEnvSnapshot;
  initial: CloudProjectEnvSpec;
  onNotify?: (() => Promise<boolean>) | undefined;
  canEdit: boolean;
  onApply: (
    action: CloudEnvApply["action"],
    spec: CloudProjectEnvSpec,
    expected: CloudProjectEnvSpec | null,
  ) => Promise<string | null>;
  refresh: () => void;
}) {
  const gt = useGT();
  const [edit, setEdit] = useState<{
    draft: CloudProjectEnvSpec;
    expected: CloudProjectEnvSpec | null;
  } | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const draft = edit?.draft ?? snapshot.spec ?? initial;
  const spec = validated(draft);
  const saved = snapshot.spec;
  const expected =
    edit && !(saved && spec && serializeCloudEnv(saved) === serializeCloudEnv(spec))
      ? edit.expected
      : saved;
  const valid = !!spec && (!expected || expected.projectSlug === spec.projectSlug);
  const states = {
    unconfigured: gt`Not configured`,
    unavailable: gt`Docker unavailable`,
    missing: gt`Not created`,
    running: gt`Running`,
    stopped: gt`Stopped`,
    conflict: gt`Name conflict`,
    "rebuild-required": gt`Rebuild required`,
  };
  const running = snapshot.running ?? snapshot.state === "running";
  const apply = async (action: CloudEnvApply["action"]) => {
    // Stop targets the last saved configuration, even with an incomplete draft.
    const target = action === "stop" ? saved : spec;
    if (!target || (action !== "stop" && !valid) || !canEdit || pending) return;
    if (action === "rebuild" || action === "reconcile") {
      const api = readLocalApi();
      if (
        !api ||
        !(await api.dialogs.confirm(
          action === "rebuild"
            ? gt`Replace the container and run setup? Container-only files will be lost. Named volumes are kept.`
            : gt`Save this manifest and run its image, packages and setup commands?`,
        ))
      )
        return;
    }
    setNotice(null);
    setPending(true);
    try {
      const message = await onApply(action, target, action === "stop" ? saved : expected);
      setError(message);
      if (!message && action !== "stop") setEdit(null);
    } catch {
      setError(gt`An error occurred.`);
    } finally {
      setPending(false);
      refresh();
    }
  };
  const disabled = !valid || pending || !canEdit;
  return (
    <div className="grid min-w-0 gap-3 py-3">
      <div className="flex flex-wrap items-center gap-2">
        {snapshot.state === "rebuild-required" && snapshot.running !== undefined && (
          <Badge variant={running ? "success" : "secondary"}>
            {running ? states.running : states.stopped}
          </Badge>
        )}
        <Badge variant={snapshot.state === "running" ? "success" : "secondary"}>
          {states[snapshot.state]}
        </Badge>
        <code className="min-w-0 break-all text-xs">
          {snapshot.spec?.runtime.baseImage ?? spec?.runtime.baseImage}
        </code>
        <div className="ml-auto">
          <Button
            size="sm"
            variant="outline"
            disabled={pending}
            onClick={refresh}
          >{gt`Refresh`}</Button>
        </div>
      </div>
      {snapshot.repositories.map((repo) => (
        <div key={repo.path} className="flex flex-wrap justify-between gap-2 text-xs">
          <code>{repo.path}</code>
          <span className="break-all text-muted-foreground">{repo.status}</span>
        </div>
      ))}
      <CloudEnvForm
        draft={draft}
        locked={!!expected}
        disabled={!canEdit || pending}
        onChange={(next) => {
          setEdit({ draft: next, expected });
          setError(null);
          setNotice(null);
        }}
      />
      <p className="text-xs text-muted-foreground">{gt`Commit cloud-env.json to Git. Use environment variable names only.`}</p>
      {notice && (
        <p role="status" className="text-xs text-muted-foreground">
          {notice}
        </p>
      )}
      {!valid && (
        <p
          role="alert"
          className="text-sm text-destructive-foreground"
        >{gt`Check the GitHub URLs, unique folders, project slug and runtime settings.`}</p>
      )}
      {error && (
        <p role="alert" className="text-sm text-destructive-foreground">
          {error}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        {canEdit && (
          <>
            <Button
              size="sm"
              disabled={disabled}
              onClick={() => void apply("reconcile")}
            >{gt`Reconcile`}</Button>
            <Button
              size="sm"
              variant="outline"
              disabled={disabled}
              onClick={() => void apply("save")}
            >{gt`Save`}</Button>
            {running && saved && (
              <Button
                size="sm"
                variant="outline"
                disabled={pending}
                onClick={() => void apply("stop")}
              >{gt`Stop`}</Button>
            )}
            {snapshot.spec && (
              <Button
                size="sm"
                variant="destructive-outline"
                disabled={disabled}
                onClick={() => void apply("rebuild")}
              >{gt`Rebuild`}</Button>
            )}
            {edit && (
              <Button
                size="sm"
                variant="outline"
                disabled={pending}
                onClick={() => {
                  setEdit(null);
                  setError(null);
                }}
              >{gt`Discard changes`}</Button>
            )}
          </>
        )}
        {onNotify && (
          <Button
            size="sm"
            variant="outline"
            disabled={pending || !!edit}
            onClick={async () => {
              setPending(true);
              setError(null);
              setNotice(null);
              try {
                setNotice(
                  (await onNotify())
                    ? gt`Coordinator notified`
                    : gt`Open a Coordinator thread for this project first.`,
                );
              } catch {
                setError(gt`Could not notify Coordinator.`);
              } finally {
                setPending(false);
              }
            }}
          >{gt`Notify Coordinator`}</Button>
        )}
        {spec && (
          <Button
            size="sm"
            variant="outline"
            render={
              <a
                download="cloud-env.json"
                href={
                  "data:application/json;charset=utf-8," +
                  encodeURIComponent(serializeCloudEnv(spec))
                }
              />
            }
          >{gt`Export`}</Button>
        )}
      </div>
    </div>
  );
}

function CloudCheckout({
  member,
  expanded = false,
}: {
  member: SidebarProjectGroupMember;
  expanded?: boolean;
}) {
  const { environmentId, id: projectId } = member;
  const gt = useGT();
  const [open, setOpen] = useState(expanded);
  const canRead = useEnvironmentScope(environmentId, AuthFilesystemReadScope);
  const canEdit = useAtomValue(
    projectContextEnvironment.cloudEnvApply.permissionAtom(environmentId),
  );
  const query = useEnvironmentQuery(
    open && canRead
      ? projectContextEnvironment.cloudEnvStatus({ environmentId, input: { projectId } })
      : null,
    useMessages(),
  );
  const command = useAtomCommand(projectContextEnvironment.cloudEnvApply, { reportFailure: false });
  const canNotify = useAtomValue(
    projectContextEnvironment.notifyCoordinator.permissionAtom(environmentId),
  );
  const notify = useAtomCommand(projectContextEnvironment.notifyCoordinator, {
    reportFailure: false,
  });
  if (!canRead) return null;
  const editor = (
    <>
      {open && query.error && <p role="alert">{query.error}</p>}
      {open && query.data && (
        <CloudEnvEditor
          snapshot={query.data}
          initial={starter(member)}
          canEdit={canEdit}
          refresh={query.refresh}
          onNotify={
            canNotify
              ? async () => {
                  const result = await notify({ environmentId, input: { projectId } });
                  if (result._tag === "Failure") throw squashAtomCommandFailure(result);
                  return result.value;
                }
              : undefined
          }
          onApply={async (action, spec, expected) => {
            const result = await command({
              environmentId,
              input: { projectId, action, spec, expected },
            });
            if (result._tag === "Success") return null;
            const error = squashAtomCommandFailure(result);
            return error instanceof Error ? error.message : gt`An error occurred.`;
          }}
        />
      )}
    </>
  );
  if (expanded) return editor;
  return (
    <SettingsRow
      title={member.environmentLabel ?? member.environmentId}
      description={member.workspaceRoot}
      control={
        <Button size="sm" variant="outline" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? gt`Close` : gt`Manage`}
        </Button>
      }
    >
      {editor}
    </SettingsRow>
  );
}

export function ProjectCloudEnvSettings({
  members,
}: {
  members: readonly SidebarProjectGroupMember[];
}) {
  const gt = useGT();
  const checkouts = members.filter((member) => !member.isScratch);
  if (!checkouts.length) return null;
  return (
    <SettingsSection title={gt`Cloud environment`}>
      {checkouts.map((member) => (
        <CloudCheckout key={member.physicalProjectKey} member={member} />
      ))}
    </SettingsSection>
  );
}

export function CloudEnvDialog({ children }: { children: ReactNode }) {
  const gt = useGT();
  return (
    <Dialog>
      <DialogTrigger
        render={
          <Button
            size="icon-xs"
            variant="ghost-muted"
            aria-label={gt`Cloud environment`}
            title={gt`Cloud environment`}
          />
        }
      >
        <CloudIcon />
      </DialogTrigger>
      <DialogPopup className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{gt`Cloud environment`}</DialogTitle>
        </DialogHeader>
        <DialogPanel>{children}</DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}

export function HubCloudEnvironment({ member }: { member: SidebarProjectGroupMember }) {
  const canRead = useEnvironmentScope(member.environmentId, AuthFilesystemReadScope);
  return canRead && !member.isScratch ? (
    <CloudEnvDialog>
      <CloudCheckout member={member} expanded />
    </CloudEnvDialog>
  ) : null;
}
