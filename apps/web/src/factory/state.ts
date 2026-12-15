import { createEnvironmentRpcQueryAtomFamily } from "@t3tools/client-runtime/state/runtime";
import { WS_METHODS } from "@t3tools/contracts";
import * as Result from "effect/Result";
import { Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { useConnectedEnvironmentIds, usePrimaryEnvironmentId } from "../state/environments";
import { useEnvironmentQuery } from "../state/query";
import { decodeFactoryStatus, type FactoryStatus } from "./types";

const REFRESH_EVERY_MS = 60_000;
export const STALE_AFTER_MS = 10 * 60_000;

export const isFactoryReadingStale = (capturedAt: number, now: number) =>
  now - capturedAt > STALE_AFTER_MS;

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

const factoryStatus = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:factory:status",
  tag: WS_METHODS.factoryStatus,
  staleTimeMs: REFRESH_EVERY_MS,
  refreshTrigger: () => visibleMinuteAtom,
});

export type FactoryReading =
  | { readonly state: "waiting" | "empty" | "failed" }
  | { readonly state: "unreadable"; readonly paths: ReadonlyArray<string> }
  | { readonly state: "ready"; readonly status: FactoryStatus; readonly refreshFailed: boolean };

export const readFactoryStatusText = (text: string | null): FactoryReading => {
  if (text === null) return { state: "empty" };
  return Result.match(decodeFactoryStatus(text), {
    onFailure: (paths) => ({ state: "unreadable", paths }),
    onSuccess: (status) => ({ state: "ready", status, refreshFailed: false }),
  });
};

export const resolveFactoryStatusReading = (status: {
  readonly data: string | null;
  readonly error: string | null;
  readonly isSuccess: boolean;
}): FactoryReading => {
  if (status.data === null) {
    if (status.isSuccess) return { state: "empty" };
    return { state: status.error === null ? "waiting" : "failed" };
  }
  return readFactoryStatusText(status.data);
};

/** The status document on this Mac, or on the connected one where the app has no server of its own. */
export function useFactoryReading(): {
  readonly reading: FactoryReading;
  readonly refresh: () => void;
} {
  const primaryId = usePrimaryEnvironmentId();
  const connectedIds = useConnectedEnvironmentIds();
  const environmentId = primaryId ?? connectedIds[0] ?? null;
  const status = useEnvironmentQuery(
    environmentId === null
      ? null
      : factoryStatus({
          environmentId,
          input: {},
        }),
  );
  const reading = ((): FactoryReading => {
    if (environmentId === null) return { state: "waiting" };
    const read = resolveFactoryStatusReading(status);
    return read.state === "ready" ? { ...read, refreshFailed: status.error !== null } : read;
  })();
  return { reading, refresh: status.refresh };
}
