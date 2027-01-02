import {
  managedRuntimeModeDenial,
  type ManagedPolicySummary,
} from "@t3tools/contracts/managedPolicy";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { EnvironmentThreadShell } from "./models.ts";

/**
 * Whether a project sets its own runtime default (in Settings or its t3.json). `environment` means
 * the general default applies, so the project's last-used mode still counts.
 */
export function projectRuntimeModeIsSet(source: "environment" | "project" | "t3.json"): boolean {
  return source === "project" || source === "t3.json";
}

/**
 * The runtime mode a new thread starts in. A mode picked in the unsent draft always wins, even Full
 * access after Auto. Then an explicit project default, then the mode last used in the project, then
 * the general default. `lastUsed` only counts when the project default is unset.
 */
export function resolveInheritedRuntimeMode(input: {
  readonly picked: RuntimeMode | null;
  readonly projectDefaultSet: boolean;
  readonly projectDefault: RuntimeMode;
  readonly lastUsed: RuntimeMode | null;
  readonly managedPolicy?: ManagedPolicySummary | undefined;
}): RuntimeMode {
  if (input.picked !== null) return input.picked;
  if (input.projectDefaultSet) return input.projectDefault;
  // A last-used mode above the administrator's ceiling yields to the policy-clamped default.
  const lastUsed =
    input.lastUsed !== null &&
    managedRuntimeModeDenial(input.managedPolicy, input.lastUsed) === undefined
      ? input.lastUsed
      : null;
  return lastUsed ?? input.projectDefault;
}

/**
 * The mode the user last sent a message in, in this project. Subagent and delegated threads, and
 * threads the user never wrote in, do not count.
 */
export function lastUsedRuntimeModeInProject(
  project: { readonly environmentId: string; readonly projectId: string },
  shells: ReadonlyArray<EnvironmentThreadShell>,
): RuntimeMode | null {
  let latest: { readonly at: string; readonly runtimeMode: RuntimeMode } | null = null;
  for (const shell of shells) {
    if (shell.environmentId !== project.environmentId || shell.projectId !== project.projectId) {
      continue;
    }
    // Same rule as isDelegatedAppThread (contracts), which cannot take the shell's null delegatedFrom.
    if (shell.lineage.relationshipToParent === "subagent" || shell.delegatedFrom != null) continue;
    // The server's authored time excludes scheduled and agent messages. An older server omits it, so
    // there the last user-role message is the best available signal.
    const at =
      shell.latestUserAuthoredMessageAt !== undefined
        ? shell.latestUserAuthoredMessageAt
        : shell.latestUserMessageAt;
    if (at === null) continue;
    if (latest === null || at > latest.at) latest = { at, runtimeMode: shell.runtimeMode };
  }
  return latest?.runtimeMode ?? null;
}
