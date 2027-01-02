import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { environmentCatalog } from "./connection/catalog";
import {
  abandonEarlyStart,
  earlyStart,
  resolveServerAuthGateState,
} from "./environments/primary/auth";
import { ensureClientSettingsHydrated, getClientSettings } from "./hooks/useSettings";
import { appAtomRegistry } from "./rpc/atomRegistry";
import { primaryEnvironmentIdAtom } from "./state/primaryEnvironment";
import { environmentServerConfigsAtom } from "./state/server";
import { environmentShell } from "./state/shell";
import { waitForAtomValue } from "./state/waitForAtomValue";

// The home page opens a draft from the saved projects and settings, so it needs both before it
// mounts. They load separately.
const savedWorkspaceAtom = Atom.make((get) => {
  const environmentId = get(primaryEnvironmentIdAtom);
  if (environmentId === null || environmentId !== earlyStart.environmentId) return false;
  if (!get(environmentServerConfigsAtom).has(environmentId)) return false;
  return Option.exists(get(environmentShell.stateValueAtom(environmentId)).snapshot, (saved) =>
    saved.projects.some((project) => project.archivedAt == null),
  );
}).pipe(Atom.withLabel("web-saved-workspace"));

async function savedWorkspaceReady() {
  await ensureClientSettingsHydrated();
  // First-run setup needs the live server to decide.
  if (getClientSettings().onboardingCompletedAt === null) return false;
  const ready = await waitForAtomValue({
    registry: appAtomRegistry,
    atom: savedWorkspaceAtom,
    predicate: Boolean,
    timeoutMs: 5_000,
  });
  const { environmentId, accepted } = earlyStart;
  if (!ready || environmentId === null) return false;
  const stateAtom = environmentCatalog.stateAtom(environmentId);
  // A start longer than the setup timeout leaves the connection backing off.
  void accepted.promise.then(() => {
    if (!AsyncResult.getOrElse(appAtomRegistry.get(stateAtom), () => null)?.lastFailure) return;
    void runAtomCommand(appAtomRegistry, environmentCatalog.retryNow, environmentId, {
      reportFailure: false,
    });
  });
  const stop = appAtomRegistry.subscribe(stateAtom, (result) => {
    const phase = AsyncResult.getOrElse(result, () => null)?.phase;
    if (phase !== "connected" && phase !== "blocked") return;
    stop();
    // The server refused the session or is another install.
    if (phase === "blocked") abandonEarlyStart();
  });
  return true;
}

export const resolveRootAuthGateState = () => resolveServerAuthGateState(savedWorkspaceReady);
