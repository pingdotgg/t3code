import type {
  ModelSelection,
  OrchestratorMcpDelegateTaskInput,
  OrchestratorMcpTarget,
  PluginDelegationRole,
  PluginManifest,
  ProjectId,
  ServerProvider,
} from "@t3tools/contracts";

export function listPluginRoles(manifests: ReadonlyArray<PluginManifest>, projectId: ProjectId) {
  const byRole = new Map<string, PluginDelegationRole>();
  for (const plugin of manifests) {
    for (const entry of plugin.contributes?.providerTools?.roles ?? []) {
      if (entry.projectId !== undefined && entry.projectId !== projectId) continue;
      const current = byRole.get(entry.role);
      if (
        current === undefined ||
        (current.projectId === undefined && entry.projectId === projectId)
      ) {
        byRole.set(entry.role, entry);
      }
    }
  }
  return [...byRole.values()];
}

export function resolvePluginRole(
  manifests: ReadonlyArray<PluginManifest>,
  projectId: ProjectId,
  input: OrchestratorMcpDelegateTaskInput,
) {
  if (input.role === undefined) return { target: input.target };
  const role = listPluginRoles(manifests, projectId).find((entry) => entry.role === input.role);
  if (role === undefined) return { target: input.target };

  const target = input.target;
  const explicitModel =
    target?.model !== undefined ||
    target?.providerInstanceId !== undefined ||
    target?.driverKind !== undefined;
  const resolvedTarget: OrchestratorMcpTarget | undefined = explicitModel
    ? target
    : {
        ...target,
        providerInstanceId: role.selection.instanceId,
        model: role.selection.model,
        ...(target?.options !== undefined || role.selection.options === undefined
          ? {}
          : { options: role.selection.options }),
      };
  return { target: resolvedTarget, instructions: role.instructions };
}

export function poolFallback(
  manifests: ReadonlyArray<PluginManifest>,
  providers: ReadonlyArray<ServerProvider>,
  selection: ModelSelection,
  now: number,
): ModelSelection | undefined {
  const current = providers.find((provider) => provider.instanceId === selection.instanceId);
  if (current === undefined) return undefined;
  const pool = manifests
    .flatMap((manifest) => manifest.contributes?.providerTools?.accountPools ?? [])
    .find(({ members }) => members.includes(current.instanceId));
  if (pool === undefined) return undefined;
  for (const member of pool.members) {
    if (member === current.instanceId) continue;
    const provider = providers.find((candidate) => candidate.instanceId === member);
    if (
      provider?.driver !== current.driver ||
      !provider.enabled ||
      provider.status !== "ready" ||
      provider.auth.status === "unauthenticated"
    )
      continue;
    const model = provider.models.find(({ slug }) => slug === selection.model);
    if (model === undefined) continue;
    if (
      provider.usageLimits?.windows.some(
        (window) =>
          window.usedPercent >= 100 &&
          (window.modelIds === undefined || window.modelIds.includes(selection.model)) &&
          (window.resetsAt === undefined || Date.parse(window.resetsAt) > now),
      )
    )
      continue;
    return { ...selection, instanceId: member };
  }
  return undefined;
}
