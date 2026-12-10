import type { ProviderInstanceId, ProviderInstanceMutation } from "@t3tools/contracts";
import type * as Path from "effect/Path";

const ACCOUNT_HOME_FIELDS: Readonly<Record<string, { field: string; folder: string }>> = {
  claudeAgent: { field: "homePath", folder: "home" },
  codex: { field: "shadowHomePath", folder: "shadow" },
};

/** The folder K2 Code keeps one account's sign-in in. Codex's ChatGPT connection uses the same one. */
const managedAccountHomePath = (
  path: Path.Path,
  stateDir: string,
  driver: string,
  instanceId: ProviderInstanceId,
) =>
  path.join(stateDir, "providers", driver, instanceId, ACCOUNT_HOME_FIELDS[driver]?.folder ?? "");

/**
 * An account added in the app asks for `managedHome` instead of naming a folder, because only the
 * server knows its state directory. A folder the user set stays theirs.
 */
export function withManagedAccountHome(
  mutation: ProviderInstanceMutation,
  path: Path.Path,
  stateDir: string,
): ProviderInstanceMutation {
  if (mutation.operation === "remove") return mutation;
  const account = ACCOUNT_HOME_FIELDS[mutation.instance.driver];
  const config = mutation.instance.config;
  if (account === undefined || typeof config !== "object" || config === null) return mutation;
  const fields = config as Record<string, unknown>;
  if (fields.managedHome !== true) return mutation;
  const current = fields[account.field];
  if (typeof current === "string" && current.trim().length > 0) return mutation;
  const home = managedAccountHomePath(
    path,
    stateDir,
    mutation.instance.driver,
    mutation.instanceId,
  );
  return {
    ...mutation,
    instance: { ...mutation.instance, config: { ...fields, [account.field]: home } },
  };
}
