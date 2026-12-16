import { useAtomValue } from "@effect/atom-react";
import {
  AuthFilesystemReadScope,
  parseCloudEnv,
  serializeCloudEnv,
  type CloudEnvApply,
  type CloudEnvSnapshot,
  type CloudProjectEnvSpec,
} from "@t3tools/contracts";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { useGT, useMessages } from "gt-react";
import { useState } from "react";
import { readLocalApi } from "~/localApi";
import type { SidebarProjectGroupMember } from "~/sidebarProjectGrouping";
import { projectContextEnvironment } from "~/state/projectContext";
import { useEnvironmentQuery } from "~/state/query";
import { useEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";
import { SettingsRow, SettingsSection } from "./settingsLayout";

function starter(member: SidebarProjectGroupMember) {
  const identity = member.repositoryIdentity;
  const url =
    identity?.origin?.remoteUrl?.replace(/^git@github\.com:/, "https://github.com/") ??
    identity?.webUrl;
  return JSON.stringify(
    {
      projectSlug: member.title
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "")
        .slice(0, 63),
      displayName: member.title,
      repositories: [
        {
          url:
            url && /^https:\/\/github\.com\/[\w-]+\/[\w.-]+$/.test(url)
              ? url
              : "https://github.com/",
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
    } satisfies CloudProjectEnvSpec,
    null,
    2,
  );
}
function validated(text: string) {
  try {
    return parseCloudEnv(text);
  } catch {
    return null;
  }
}

export function CloudEnvEditor({
  snapshot,
  initial,
  canEdit,
  onApply,
  refresh,
}: {
  snapshot: CloudEnvSnapshot;
  initial: string;
  canEdit: boolean;
  onApply: (
    action: CloudEnvApply["action"],
    spec: CloudProjectEnvSpec,
    expected: CloudProjectEnvSpec | null,
  ) => Promise<string | null>;
  refresh: () => void;
}) {
  const gt = useGT();
  const [edit, setEdit] = useState<{ text: string; expected: CloudProjectEnvSpec | null } | null>(
    null,
  );
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const text = edit?.text ?? (snapshot.spec ? serializeCloudEnv(snapshot.spec) : initial);
  const spec = validated(text);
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
  const apply = async (action: CloudEnvApply["action"]) => {
    if (!spec || !valid || !canEdit || pending) return;
    if (action === "rebuild" || action === "reconcile") {
      const api = readLocalApi();
      if (
        !api ||
        !(await api.dialogs.confirm(
          action === "rebuild"
            ? gt`Replace the container and run setup? Only /workspace is preserved.`
            : gt`Save this manifest and run its image, packages and setup commands?`,
        ))
      )
        return;
    }
    setPending(true);
    const message = await onApply(action, spec, expected);
    setPending(false);
    setError(message);
    if (!message) setEdit(null);
    refresh();
  };
  const disabled = !valid || pending || !canEdit;
  return (
    <div className="grid min-w-0 gap-3 py-3">
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant={snapshot.state === "running" ? "success" : "secondary"}>
          {states[snapshot.state]}
        </Badge>
        <code className="text-xs">{spec?.runtime.baseImage}</code>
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
      <p className="text-sm text-muted-foreground">{gt`Commit cloud-env.json to Git. Use environment variable names only.`}</p>
      <Textarea
        rows={10}
        aria-label="cloud-env.json"
        spellCheck={false}
        readOnly={!canEdit || pending}
        value={text}
        onChange={(event) => {
          setEdit({ text: event.target.value, expected });
          setError(null);
        }}
      />
      {!valid && (
        <p
          role="alert"
          className="text-sm text-destructive-foreground"
        >{gt`Check the manifest, GitHub URLs and project slug.`}</p>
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
            {snapshot.state === "running" && (
              <Button
                size="sm"
                variant="outline"
                disabled={disabled || !!edit}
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

function CloudCheckout({ member }: { member: SidebarProjectGroupMember }) {
  const { environmentId, id: projectId } = member;
  const gt = useGT();
  const [open, setOpen] = useState(false);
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
  if (!canRead) return null;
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
      {open && query.error && <p role="alert">{query.error}</p>}
      {open && query.data && (
        <CloudEnvEditor
          snapshot={query.data}
          initial={starter(member)}
          canEdit={canEdit}
          refresh={query.refresh}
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
