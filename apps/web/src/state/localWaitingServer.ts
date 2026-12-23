import { AuthEnvironmentMaintainScope, sessionGrantsScope } from "@t3tools/contracts/auth";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { environmentCatalog } from "../connection/catalog";
import { desktopUpdateStateAtom } from "./desktopUpdate";
import { primaryEnvironmentIdAtom } from "./primaryEnvironment";
import { serverEnvironment } from "./server";
import { environmentSession } from "./session";

/**
 * This app's own server, when it can install `version` and wait for its threads first. The dialog
 * and the installer both ask this, so what one promises the other does. Null means installing goes
 * through the desktop bridge, which interrupts them.
 */
export const localWaitingServerAtom = Atom.family((version: string) =>
  Atom.make((get) => {
    const environmentId = get(primaryEnvironmentIdAtom);
    if (
      environmentId === null ||
      // A WSL backend stops with this app too, and this server cannot see its threads.
      window.desktopBridge?.getLocalEnvironmentBootstraps().length !== 1
    ) {
      return null;
    }
    const connection = AsyncResult.getOrElse(
      get(environmentCatalog.stateAtom(environmentId)),
      () => null,
    );
    const session = AsyncResult.getOrElse(
      get(environmentSession.sessionStateAtom(environmentId)),
      () => null,
    );
    const config = get(serverEnvironment.configValueAtom(environmentId));
    const update = AsyncResult.getOrElse(get(desktopUpdateStateAtom), () => null);
    return connection?.phase === "connected" &&
      config?.environment.capabilities.serverUpdateWaitsForWork === true &&
      session?.authenticated === true &&
      sessionGrantsScope(session, AuthEnvironmentMaintainScope) &&
      // The server refuses to retry a version that did not apply; only this app may.
      update?.notAppliedVersion !== version
      ? environmentId
      : null;
  }).pipe(Atom.withLabel(`web-local-waiting-server:${version}`)),
);
