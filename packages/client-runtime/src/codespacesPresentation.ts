import type {
  CodespacesManagedEnvironment,
  CodespacesOperation,
  CodespacesSnapshot,
  ProjectId,
} from "@t3tools/contracts";
import { mSource, msg, type M } from "gt-i18n";

export function projectCodespaceNames(
  snapshot: CodespacesSnapshot | null,
  projectId: ProjectId,
  reclaimableNames: readonly string[] = [],
) {
  const bindings = snapshot?.projectBindings ?? [];
  const attached = new Set(bindings.map(({ name }) => name));
  return new Set([
    ...reclaimableNames,
    ...bindings.filter((binding) => binding.projectId === projectId).map(({ name }) => name),
    ...(snapshot?.environments ?? [])
      .filter(({ name, hostProjectId }) => !hostProjectId && !attached.has(name))
      .map(({ name }) => name),
  ]);
}

export function projectCodespaceHosts(
  snapshot: CodespacesSnapshot | null,
  projectId: ProjectId,
  account: string | undefined,
) {
  return (
    snapshot?.environments
      .filter((host) => host.hostProjectId === projectId && host.account === account)
      .sort((left, right) => (left.hostNumber ?? 0) - (right.hostNumber ?? 0)) ?? []
  );
}

export function projectCodespaceLabel(
  host: CodespacesManagedEnvironment,
  peers: readonly CodespacesManagedEnvironment[],
  resolve: M = mSource,
) {
  return peers.length > 1 && host.hostNumber
    ? resolve(msg`GitHub Codespace ${{ number: host.hostNumber }}`)
    : resolve(msg("GitHub Codespace"));
}

/** Missing capabilities wait for config; a loaded host without the flag is local-only. */
export function codespacesProjectSendBlockReason(
  capabilities: { readonly codespaces?: boolean } | null | undefined,
  query: { data: unknown | null; error: string | null; isPending: boolean },
  resolve: M = mSource,
): string | null {
  const checking = () => resolve(msg("Checking execution location"));
  if (capabilities == null) return checking();
  if (capabilities.codespaces !== true) return null;
  if (query.isPending || (query.data === null && query.error === null)) return checking();
  return query.error === null
    ? null
    : resolve(msg("Could not check execution location. Retry before sending."));
}

const codespacesActionLabels = {
  create: msg("Creating Codespace"),
  start: msg("Starting Codespace"),
  connect: msg("Connecting workspace"),
  stop: msg("Stopping Codespace"),
  delete: msg("Deleting Codespace"),
  rebuild: msg("Rebuilding Codespace"),
  update: msg("Updating Codespace"),
} as const;

const codespacesSucceededLabels = {
  create: msg("Codespace created"),
  start: msg("Codespace resumed"),
  connect: msg("Workspace connected"),
  stop: msg("Codespace stopped"),
  delete: msg("Codespace deleted"),
  rebuild: msg("Codespace rebuilt"),
  update: msg("Codespace updated"),
} as const;

const codespacesStages: Record<string, { label: string; description: string }> = {
  creating: {
    label: msg("Creating Codespace"),
    description: msg("GitHub is building your container. This can take a few minutes."),
  },
  starting: {
    label: msg("Starting Codespace"),
    description: msg("Waiting for GitHub to start compute."),
  },
  bootstrapping: {
    label: msg("Connecting workspace"),
    description: msg("Preparing remote tools and connecting over SSH."),
  },
  stopping: {
    label: msg("Stopping Codespace"),
    description: msg("Waiting for GitHub to confirm compute has stopped."),
  },
  deleting: {
    label: msg("Deleting Codespace"),
    description: msg("Waiting for GitHub to delete this workspace."),
  },
  rebuilding: {
    label: msg("Rebuilding Codespace"),
    description: msg("Waiting for GitHub to rebuild the container."),
  },
};

/** Copy follows persisted lifecycle stages; it never estimates progress. */
export function codespacesOperationPresentation(
  operation: CodespacesOperation,
  resolve: M = mSource,
) {
  if (operation.status === "failed")
    return {
      label: resolve(msg("Codespace needs attention")),
      description: operation.message,
      tone: "error" as const,
      logHelpUrl:
        !operation.projectHost &&
        ["create", "start", "connect", "rebuild"].includes(operation.action)
          ? "https://docs.github.com/en/codespaces/troubleshooting/github-codespaces-logs#creation-logs"
          : null,
    };
  if (operation.status === "succeeded")
    return {
      label: resolve(
        codespacesSucceededLabels[
          operation.projectHost && operation.action === "connect" ? "start" : operation.action
        ],
      ),
      description:
        operation.action === "stop"
          ? resolve(msg("Compute has stopped. Storage usage continues until deletion."))
          : operation.action === "delete"
            ? operation.projectHost
              ? resolve(msg("GitHub deleted the Codespace and its saved thread history."))
              : resolve(msg("Your local thread history remains on this T3 host."))
            : "",
      tone: "success" as const,
      logHelpUrl: null,
    };
  const stage =
    operation.stage === "accepted"
      ? {
          label: codespacesActionLabels[operation.action],
          description: msg("Request accepted by your T3 host."),
        }
      : codespacesStages[
          operation.projectHost && operation.stage === "bootstrapping"
            ? "starting"
            : operation.stage
        ];
  return {
    ...(stage
      ? { label: resolve(stage.label), description: resolve(stage.description) }
      : {
          label: resolve(codespacesActionLabels[operation.action]),
          description: operation.message,
        }),
    tone: "info" as const,
    logHelpUrl: null,
  };
}

export function codespaceStateLabel(state: string | undefined, resolve: M = mSource) {
  switch (state) {
    case "Available":
      return resolve(msg({ context: "GitHub Codespace state" })`Running`);
    case "Shutdown":
      return resolve(msg({ context: "GitHub Codespace state" })`Stopped`);
    case "ShuttingDown":
      return resolve(msg({ context: "GitHub Codespace state" })`Stopping`);
    case "Starting":
      return resolve(msg({ context: "GitHub Codespace state" })`Starting`);
    case "Created":
    case "Queued":
    case "Provisioning":
      return resolve(msg({ context: "GitHub Codespace state" })`Preparing`);
    case "Rebuilding":
      return resolve(msg({ context: "GitHub Codespace state" })`Rebuilding`);
    case "Unavailable":
      return resolve(msg({ context: "GitHub Codespace state" })`Unavailable`);
    case "Failed":
      return resolve(msg({ context: "GitHub Codespace state" })`Needs attention`);
    default:
      return state ?? resolve(msg({ context: "GitHub Codespace state" })`Disconnected`);
  }
}

/** Draft setup for local review before the user sends it to their agent. */
export function codespacesSetupPrompt(existingPrompt: string) {
  const introduction =
    "Make this project compatible with GitHub Codespaces. Inspect its stack and existing setup, then add or update .devcontainer/devcontainer.json and supporting files only where needed.";
  if (existingPrompt.includes(introduction)) return existingPrompt;
  const instruction =
    introduction +
    " T3 uses GitHub's blank Codespaces template and puts the project checkout under /workspaces/{project_name}. A devcontainer is optional. Preserve existing configurations. Do not rebuild, replace, stop, or delete the Codespace. Explain image or feature requirements that cannot be applied safely to it. Check available memory before proposing dependency installation. Use enforceable memory limits for setup commands; if those are unavailable or installation would exceed them, explain how the user can finish setup manually. Do not run an unrestricted dependency installation. Keep T3 thread history and provider login on my T3 host; do not copy credentials or require provider sign-in in the Codespace. Validate the configuration and explain what I need to commit before creating a Codespace from Run on or attaching the project in Settings, Environments, Codespaces. Do not create a Codespace or push changes without my approval.";
  return existingPrompt.trim() ? `${existingPrompt}\n\n${instruction}` : instruction;
}
