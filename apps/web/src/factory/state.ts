import { useAtomValue } from "@effect/atom-react";
import { createEnvironmentRpcQueryAtomFamily } from "@t3tools/client-runtime/state/runtime";
import {
  AuthFilesystemReadScope,
  type ProjectReadFileResult,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Result from "effect/Result";
import { Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { useConnectedEnvironmentIds, usePrimaryEnvironmentId } from "../state/environments";
import { useEnvironmentQuery } from "../state/query";
import { serverEnvironment } from "../state/server";
import { useEnvironmentScopeDenied } from "../state/session";
import { decodeFactoryStatus, type FactoryStatus } from "./types";

const REFRESH_EVERY_MS = 60_000;

/** Changes each minute the page is in view, and when it comes back into view. */
const visibleMinuteAtom = Atom.make((get) => {
  let changes = 0;
  let timer: ReturnType<typeof setInterval> | undefined;
  const change = () => get.setSelf(++changes);
  const follow = () => {
    clearInterval(timer);
    timer =
      document.visibilityState === "visible" ? setInterval(change, REFRESH_EVERY_MS) : undefined;
  };
  const onVisibilityChange = () => {
    if (document.visibilityState === "visible") change();
    follow();
  };
  follow();
  document.addEventListener("visibilitychange", onVisibilityChange);
  get.addFinalizer(() => {
    clearInterval(timer);
    document.removeEventListener("visibilitychange", onVisibilityChange);
  });
  return changes;
}).pipe(Atom.withLabel("web-factory:visible-minute"));

const statusFile = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:factory:status-file",
  tag: WS_METHODS.projectsReadFile,
  staleTimeMs: REFRESH_EVERY_MS,
  refreshTrigger: () => visibleMinuteAtom,
});

export type FactoryReading =
  | { readonly state: "waiting" | "no-access" | "empty" | "failed" }
  | { readonly state: "unreadable"; readonly paths: ReadonlyArray<string> }
  | { readonly state: "ready"; readonly status: FactoryStatus; readonly refreshFailed: boolean };

const readFile = (file: ProjectReadFileResult): FactoryReading => {
  if (file.exists === false) return { state: "empty" };
  return Result.match(decodeFactoryStatus(file.contents), {
    onFailure: (paths) => ({ state: "unreadable", paths }),
    onSuccess: (status) => ({ state: "ready", status, refreshFailed: false }),
  });
};

/** The status document on this Mac, or on the connected one where the app has no server of its own. */
export function useFactoryReading(): {
  readonly reading: FactoryReading;
  readonly refresh: () => void;
} {
  const primaryId = usePrimaryEnvironmentId();
  const connectedIds = useConnectedEnvironmentIds();
  const environmentId = primaryId ?? connectedIds[0] ?? null;
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const home = config?.homeDirectory;
  const denied = useEnvironmentScopeDenied(environmentId, AuthFilesystemReadScope);
  const file = useEnvironmentQuery(
    environmentId === null || home === undefined || denied
      ? null
      : statusFile({
          environmentId,
          input: {
            cwd: `${home}/.infinitearch/factory`,
            relativePath: "status.json",
            allowMissing: true,
          },
        }),
  );
  const reading = ((): FactoryReading => {
    if (denied) return { state: "no-access" };
    if (file.data === null) {
      const failed = file.error !== null || (config !== null && home === undefined);
      return { state: failed ? "failed" : "waiting" };
    }
    const read = readFile(file.data);
    return read.state === "ready" ? { ...read, refreshFailed: file.error !== null } : read;
  })();
  return { reading, refresh: file.refresh };
}
