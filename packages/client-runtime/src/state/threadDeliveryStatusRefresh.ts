import type {
  EnvironmentId,
  ExecutionEnvironmentCapabilities,
  ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { parseThreadKey, threadKey } from "./entities.ts";
import { type AtomCommand, runAtomCommand } from "./runtime.ts";

const NOT_OPEN: Atom.Atom<void> = Atom.make(undefined).pipe(
  Atom.withLabel("thread-delivery-status-refresh:not-open"),
);
const NOT_REFRESHING: Atom.Atom<boolean> = Atom.make(false).pipe(
  Atom.withLabel("thread-delivery-status-refresh:none"),
);

export interface ThreadDeliveryStatusRefreshOptions {
  readonly refresh: AtomCommand<
    { readonly environmentId: EnvironmentId; readonly input: { readonly threadId: ThreadId } },
    unknown,
    unknown
  > & { readonly permissionAtom: (environmentId: EnvironmentId) => Atom.Atom<boolean> };
  readonly serverConfigAtom: (environmentId: EnvironmentId) => Atom.Atom<{
    readonly environment: {
      readonly capabilities: Pick<ExecutionEnvironmentCapabilities, "threadDeliveryStatusRefresh">;
    };
  } | null>;
  readonly threadShellAtom: (
    ref: ScopedThreadRef,
  ) => Atom.Atom<{ readonly runtime: { readonly activeRunId: string | null } | null } | null>;
}

/**
 * Mounting `openAtom` is the user opening that thread: the server classifies the thread's status
 * labels again, once per mount. `refreshingAtom` is whether such a request is still running.
 */
export function createThreadDeliveryStatusRefresh(options: ThreadDeliveryStatusRefreshOptions) {
  // Kept alive: the request outlives the view that started it, and the next view shows its end.
  const refreshingFamily = Atom.family((key: string) =>
    Atom.make(false).pipe(
      Atom.keepAlive,
      Atom.withLabel(`thread-delivery-status-refresh:running:${key}`),
    ),
  );
  const canRefreshFamily = Atom.family((key: string) => {
    const ref = parseThreadKey(key);
    return Atom.make(
      (get) =>
        get(options.serverConfigAtom(ref.environmentId))?.environment.capabilities
          .threadDeliveryStatusRefresh === true &&
        get(options.refresh.permissionAtom(ref.environmentId)) &&
        get(options.threadShellAtom(ref)) !== null,
    );
  });
  const openFamily = Atom.family((key: string) => {
    const ref = parseThreadKey(key);
    return Atom.make((get) => {
      if (!get(canRefreshFamily(key))) return;
      // Read once: a run that ends while the thread is open classifies its own reply.
      if (get.once(options.threadShellAtom(ref))?.runtime?.activeRunId != null) return;
      const registry = get.registry;
      const refreshing = refreshingFamily(key);
      registry.set(refreshing, true);
      // Not tied to this mount, so reopening the thread joins the request instead of starting one.
      void runAtomCommand(
        registry,
        options.refresh,
        { environmentId: ref.environmentId, input: { threadId: ref.threadId } },
        { reportFailure: false },
      ).then(() => registry.set(refreshing, false));
    }).pipe(Atom.withLabel(`thread-delivery-status-refresh:open:${key}`));
  });
  return {
    openAtom: (ref: ScopedThreadRef | null) =>
      ref === null ? NOT_OPEN : openFamily(threadKey(ref)),
    refreshingAtom: (ref: ScopedThreadRef | null) =>
      ref === null ? NOT_REFRESHING : refreshingFamily(threadKey(ref)),
  };
}
