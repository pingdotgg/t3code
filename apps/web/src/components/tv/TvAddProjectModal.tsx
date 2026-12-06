import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { canCreateProjectInEnvironment } from "@t3tools/client-runtime/operations/projects";
import { resolveProjectPathForDispatch } from "@t3tools/client-runtime/state/projects";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type ScopedProjectRef,
} from "@t3tools/contracts";
import { isHostPath, resolvePastedPath } from "@t3tools/shared/path";
import { T, useGT } from "gt-react";
import { useId, useState } from "react";
import { m } from "~/i18n/messages";
import { newProjectId } from "~/lib/utils";
import { useEnvironments } from "~/state/environments";
import { projectEnvironment } from "~/state/projects";
import { useEnvironmentsWithScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { TvButton, TV_FIELD, TV_MUTED, TvModal } from "./TvControls";
import { TvSelect } from "./TvSelect";

export function useTvProjectTargets() {
  const { environments } = useEnvironments();
  const allowed = useEnvironmentsWithScope(environments, AuthOrchestrationOperateScope);
  return environments
    .filter(
      (host) =>
        host.entry.enabled &&
        canCreateProjectInEnvironment(host.connection.phase) &&
        allowed.has(host.environmentId),
    )
    .map((host) => ({
      value: host.environmentId,
      label: host.label,
      primary: host.entry.target._tag === "PrimaryConnectionTarget",
      platform: host.serverConfig?.environment.platform.os ?? "unknown",
    }));
}

export function TvAddProjectModal({
  targets,
  activeHost,
  onClose,
  onCreated,
}: {
  targets: ReturnType<typeof useTvProjectTargets>;
  activeHost: EnvironmentId | null;
  onClose: () => void;
  onCreated: (project: ScopedProjectRef) => void;
}) {
  const gt = useGT();
  const id = useId();
  const [hostId, setHostId] = useState(
    () =>
      (
        targets.find((entry) => entry.value === activeHost) ??
        targets.find((entry) => entry.primary) ??
        targets[0]
      )?.value ?? null,
  );
  const [title, setTitle] = useState("");
  const [path, setPath] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const environmentId = targets.some(({ value }) => value === hostId) ? hostId : null;
  const workspaceRoot = resolveProjectPathForDispatch(
    path,
    null,
    targets.find(({ value }) => value === hostId)?.platform ?? "unknown",
  );
  const name = title.trim();
  // Registering a folder and creating a new repository both require orchestration:operate.
  const allowed = useAtomValue(projectEnvironment.createNew.permissionAtom(environmentId));
  const createNew = useAtomCommand(projectEnvironment.createNew, { reportFailure: false });
  const bindFolder = useAtomCommand(projectEnvironment.create, { reportFailure: false });

  async function submit() {
    if (environmentId === null || !name || !allowed || creating) return;
    if (workspaceRoot && !isHostPath(workspaceRoot)) {
      setError(gt`Enter an absolute path or a path starting with ~/ on the host.`);
      return;
    }
    setCreating(true);
    setError(null);
    const result = workspaceRoot
      ? await bindFolder({
          environmentId,
          input: { projectId: newProjectId(), title: name, workspaceRoot },
        })
      : await createNew({ environmentId, input: { name } });
    setCreating(false);
    if (result._tag === "Failure") {
      setError(
        thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Could not create the project`,
      );
      return;
    }
    const projectId = "projectId" in result.value ? result.value.projectId : result.value.id;
    onCreated(scopeProjectRef(environmentId, projectId));
  }

  return (
    <TvModal
      title={gt`Add project`}
      open
      onOpenChange={(open) => {
        if (!open && !creating) onClose();
      }}
    >
      <form
        className="flex min-h-0 flex-col gap-4 overflow-y-auto px-5 py-4"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <div className="grid gap-1.5">
          <label
            id={`${id}-host-label`}
            htmlFor={`${id}-host`}
            className="text-tv-small font-semibold"
          >
            <T>Host</T>
          </label>
          <TvSelect
            id={`${id}-host`}
            labelledBy={`${id}-host-label`}
            options={targets}
            value={environmentId}
            placeholder={gt`No host available`}
            onValueChange={(next) => {
              setHostId(next);
              setError(null);
            }}
            disabled={creating || targets.length === 0}
          />
        </div>
        <div className="grid gap-1.5">
          <label htmlFor={`${id}-name`} className="text-tv-small font-semibold">
            <T>Project name</T>
          </label>
          <input
            id={`${id}-name`}
            className={TV_FIELD}
            value={title}
            onChange={(event) => setTitle(event.currentTarget.value)}
            maxLength={200}
            autoComplete="off"
            required
            disabled={creating}
          />
        </div>
        <div className="grid gap-1.5">
          <label htmlFor={`${id}-path`} className="text-tv-small font-semibold">
            <T>Host folder path</T>
          </label>
          <input
            id={`${id}-path`}
            className={`${TV_FIELD} font-mono`}
            aria-describedby={`${id}-path-hint`}
            value={path}
            onChange={(event) => setPath(resolvePastedPath(path, event.currentTarget.value))}
            spellCheck={false}
            autoComplete="off"
            disabled={creating}
          />
          <p id={`${id}-path-hint`} className={`${TV_MUTED} text-tv-small`}>
            <T>
              Use an existing folder on the host, or leave blank to create a new Git repository.
            </T>
          </p>
        </div>
        {error ? (
          <p className="text-tv-small text-(--silk-rose)" role="alert">
            {error}
          </p>
        ) : null}
        <footer className="flex flex-wrap justify-end gap-2 border-t border-(--silk-soft-edge) pt-3">
          <TvButton onClick={onClose} disabled={creating}>
            <T>Cancel</T>
          </TvButton>
          <TvButton type="submit" silk disabled={!environmentId || !name || !allowed || creating}>
            {creating ? <T>Creating project…</T> : <T>Create project</T>}
          </TvButton>
        </footer>
      </form>
    </TvModal>
  );
}
