import {
  BUILTIN_DELEGATE_ROLES,
  DELEGATE_ROLE_PATTERN,
  type BuiltinDelegateRole,
  type DelegateRole,
  type DelegateRoleConfig,
  type ModelSelection,
  type ProjectId,
  type ServerSettings,
} from "@t3tools/contracts";
import { resolveProjectSettings } from "./projectSettings.ts";

const BUILTIN_DELEGATE_ROLE_MAP = new Map<string, DelegateRole>(
  BUILTIN_DELEGATE_ROLES.map((role) => [role.id, role]),
);

export function isBuiltinDelegateRole(role: string): role is BuiltinDelegateRole {
  return BUILTIN_DELEGATE_ROLE_MAP.has(role);
}

export function getBuiltinDelegateRole(role: string): DelegateRole | undefined {
  return BUILTIN_DELEGATE_ROLE_MAP.get(role);
}

export function normalizeDelegateRoleName(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "-")
    .replace(/[^a-z0-9_-]/g, "");
}

export function isValidDelegateRoleName(role: string): boolean {
  return DELEGATE_ROLE_PATTERN.test(role);
}

function ownRoleConfig(
  delegateRoles: Readonly<Record<string, DelegateRoleConfig>>,
  id: string,
): DelegateRoleConfig | undefined {
  return Object.hasOwn(delegateRoles, id) ? delegateRoles[id] : undefined;
}

function resolveRoleFromConfig(
  id: string,
  builtin: DelegateRole | undefined,
  config: DelegateRoleConfig | undefined,
): DelegateRole {
  const rawDescription =
    config?.description !== undefined && config.description !== null
      ? config.description
      : builtin?.description;
  const description =
    rawDescription !== undefined && rawDescription !== null && rawDescription.trim() !== ""
      ? rawDescription.trim()
      : null;
  const prompt =
    config?.prompt !== undefined && config.prompt !== null && config.prompt.trim() !== ""
      ? config.prompt
      : null;
  return {
    id,
    builtin: builtin !== undefined,
    enabled: config?.enabled ?? true,
    description,
    prompt,
    modelSelection: config?.modelSelection ?? null,
  };
}

export function listAllDelegateRoles(
  settings: Pick<ServerSettings, "delegateRoles">,
): readonly DelegateRole[] {
  const builtins = BUILTIN_DELEGATE_ROLES.map((builtin) =>
    resolveRoleFromConfig(builtin.id, builtin, ownRoleConfig(settings.delegateRoles, builtin.id)),
  );
  const customIds = Object.keys(settings.delegateRoles)
    .filter((id) => !BUILTIN_DELEGATE_ROLE_MAP.has(id) && isValidDelegateRoleName(id))
    .sort((left, right) => left.localeCompare(right));
  const customs = customIds.map((id) =>
    resolveRoleFromConfig(id, undefined, ownRoleConfig(settings.delegateRoles, id)),
  );
  return [...builtins, ...customs];
}

export function resolveEnabledDelegateRoles(
  settings: ServerSettings,
  projectId: ProjectId | null,
): readonly DelegateRole[] {
  const resolved =
    projectId === null ? settings : resolveProjectSettings(settings, projectId).settings;
  return listAllDelegateRoles(resolved).filter((role) => role.enabled);
}

export function isDelegateRoleDisabled(
  settings: Pick<ServerSettings, "delegateRoles">,
  role: string | undefined,
): boolean {
  if (role === undefined) return false;
  return ownRoleConfig(settings.delegateRoles, role)?.enabled === false;
}

export function resolveDelegateRoleModelSelection(
  settings: Pick<ServerSettings, "delegateRoles" | "defaultDelegateModelSelection">,
  role: string | undefined,
): ModelSelection | null {
  if (role !== undefined) {
    const configured = ownRoleConfig(settings.delegateRoles, role)?.modelSelection;
    if (configured !== undefined && configured !== null) {
      return configured;
    }
  }
  return settings.defaultDelegateModelSelection ?? null;
}

/** The optional custom prefix configured for a role, or null when unset/blank. */
export function resolveDelegateRolePrompt(
  settings: ServerSettings,
  projectId: ProjectId | null,
  role: string | undefined,
): string | null {
  if (role === undefined) return null;
  const roles = resolveProjectSettings(settings, projectId).settings.delegateRoles;
  const configured = ownRoleConfig(roles, role)?.prompt;
  if (configured === undefined || configured === null || configured.trim() === "") {
    return null;
  }
  return `${configured.trimEnd()}\n\n`;
}
