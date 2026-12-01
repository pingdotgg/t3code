import { useAtomValue } from "@effect/atom-react";
import { createPluginEnvironmentAtoms } from "@t3tools/client-runtime/state/plugins";
import { AuthOrchestrationReadScope, type EnvironmentId } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { serverEnvironment } from "./server";
import { useEnvironmentScope } from "./session";

export const pluginEnvironment = createPluginEnvironmentAtoms(connectionAtomRuntime);

const idleConfig = Atom.make(undefined);
const idlePlugins = Atom.make(AsyncResult.initial<never>());

export function useEnvironmentPlugins(
  environmentId: EnvironmentId | null,
  view: "enabled" | "full" = "enabled",
) {
  const supported = useAtomValue(
    environmentId ? serverEnvironment.configValueAtom(environmentId) : idleConfig,
    (config) => config?.environment.capabilities?.plugins === true,
  );
  const canRead = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const subscription =
    environmentId && supported && canRead
      ? pluginEnvironment.subscribe({ environmentId, input: view === "enabled" ? { view } : {} })
      : idlePlugins;
  return { supported, canRead, result: useAtomValue(subscription), subscription };
}
