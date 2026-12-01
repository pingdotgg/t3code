import { useAtomValue } from "@effect/atom-react";
import { AuthOrchestrationReadScope, type EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { useMessages } from "gt-react";

import { pluginEnvironment } from "../rpc/plugins";
import { useEnvironmentQuery } from "./query";
import { serverEnvironment } from "./server";
import { useEnvironmentScope } from "./session";

const emptyConfig = Atom.make(undefined);

export function useEnvironmentPlugins(
  environmentId: EnvironmentId | null,
  view: "enabled" | "full" = "enabled",
) {
  const supported = useAtomValue(
    environmentId === null ? emptyConfig : serverEnvironment.configValueAtom(environmentId),
    (config) => config?.environment.capabilities.plugins === true,
  );
  const canRead = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const query = useEnvironmentQuery(
    environmentId && supported && canRead
      ? pluginEnvironment.subscribe({ environmentId, input: view === "enabled" ? { view } : {} })
      : null,
    useMessages(),
  );
  return { ...query, supported, canRead };
}
