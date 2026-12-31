import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { mSource, type M } from "gt-i18n";

import {
  atomCommandFailureMessage,
  type AtomCommandResult,
  isAtomCommandInterrupted,
} from "./state/runtime.ts";

/**
 * Checks every provider again on these machines, with its models and secrets. Resolves what went
 * wrong, a line for each machine, or null.
 */
export async function refreshProvidersOn(
  environments: ReadonlyArray<{ readonly environmentId: EnvironmentId; readonly label: string }>,
  refresh: (target: {
    readonly environmentId: EnvironmentId;
    readonly input: { readonly refreshModels: true; readonly reloadSecrets: true };
  }) => Promise<AtomCommandResult<unknown, unknown>>,
  resolve: M = mSource,
): Promise<string | null> {
  const problems = await Promise.all(
    environments.map(async ({ environmentId, label }) => {
      const result = await refresh({
        environmentId,
        input: { refreshModels: true, reloadSecrets: true },
      });
      return result._tag === "Success" || isAtomCommandInterrupted(result)
        ? []
        : [`${label}: ${atomCommandFailureMessage(result, resolve)}`];
    }),
  );
  return problems.flat().join("\n") || null;
}
