import { useAtomValue } from "@effect/atom-react";
import {
  AuthOrchestrationOperateScope,
  EMPTY_EXTERNAL_FILE_APPS,
  type EnvironmentId,
  type OpenExternalFileApp,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom } from "effect/reactivity";
import { clientHostEnvironmentAtom } from "./state/clientHostEnvironment";
import { serverEnvironment } from "./state/server";
import { readEnvironmentScope, useEnvironmentScope } from "./state/session";

class ExternalFileAppsLoadError extends Schema.TaggedError<ExternalFileAppsLoadError>()(
  "ExternalFileAppsLoadError",
  { cause: Schema.Defect() },
) {}

export const externalFileAppsAtom = Atom.make(
  Effect.tryPromise({
    try: () => window.desktopBridge?.getExternalFileApps?.() ?? Promise.resolve(null),
    catch: (cause) => new ExternalFileAppsLoadError({ cause }),
  }),
).pipe(Atom.withLabel("desktop-external-file-apps"));

export function externalFileAppName(path: string): string {
  return (
    path
      .split(/[\\/]/u)
      .at(-1)
      ?.replace(/\.(exe|app)$/iu, "") ?? path
  );
}

export function useExternalFileApps(environmentId: EnvironmentId | null) {
  const isClientHost = useAtomValue(clientHostEnvironmentAtom(environmentId));
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const preferences = useAtomValue(externalFileAppsAtom);
  // A Windows desktop may host a WSL server. Its Linux paths belong to the existing WSL launcher.
  const isWsl = navigator.platform.startsWith("Win") && config?.environment.platform.os === "linux";
  const enabled =
    isClientHost && canOperate && !isWsl && window.desktopBridge?.openExternalFileApp !== undefined;
  const apps = enabled
    ? (AsyncResult.getOrElse(preferences, () => null) ?? EMPTY_EXTERNAL_FILE_APPS)
    : EMPTY_EXTERNAL_FILE_APPS;
  const open = async (request: OpenExternalFileApp) => {
    if (!enabled || environmentId === null) return "unconfigured";
    if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) return "unconfigured";
    const pending = window.desktopBridge?.openExternalFileApp?.(request);
    return pending === undefined ? "unconfigured" : pending.catch(() => "failed" as const);
  };
  return { apps, open };
}
