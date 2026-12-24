import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { expectsPrimaryEnvironment, isLocalEnvironmentDisabled } from "../cloud/hostedApp.ts";
import { DesktopBridgeRef } from "./desktop.ts";

// apps/web's BOOTSTRAP_RETRY_TIMEOUT_MS: how long its auth check retries a local server that is not up.
const LOCAL_SERVER_WAIT = "15 seconds";

/**
 * Where startup is for index.html's boot shell. apps/web keeps the shell until its root route's
 * auth check settles; on the desktop that check waits for the local server to answer, and with
 * the local environment off it returns at once.
 */
export type BootStage = "checking" | "awaiting-primary" | "done";

const UNANSWERED_PHASES = new Set(["available", "connecting", "backoff"]);

export function bootStageOf(model: {
  readonly authState: string;
  readonly environmentsReady: boolean;
  readonly environments: ReadonlyArray<{ readonly primary: boolean; readonly phase: string }>;
}): BootStage {
  if (model.authState === "checking") return "checking";
  if (model.authState !== "authenticated" || !expectsPrimaryEnvironment()) return "done";
  const primary = model.environments.find((env) => env.primary);
  const unanswered =
    primary === undefined ? !model.environmentsReady : UNANSWERED_PHASES.has(primary.phase);
  return unanswered ? "awaiting-primary" : "done";
}

const desktopWithLocalServer = Effect.map(
  DesktopBridgeRef,
  (bridge) => bridge !== undefined && !isLocalEnvironmentDisabled(bridge),
);

const element = (id: string) =>
  typeof document === "undefined" ? null : document.getElementById(id);

export function removeBootShell(): void {
  element("boot-shell")?.remove();
}

/**
 * Takes the boot shell down once the app's first real content is up: in a browser when the auth
 * check settles, on a desktop using this computer when the local server answers too.
 */
export const dismissBootShell = (stage: BootStage): Stream.Stream<never> =>
  stage === "checking"
    ? Stream.empty
    : Stream.fromEffect(
        Effect.gen(function* () {
          if (stage === "awaiting-primary" && (yield* desktopWithLocalServer)) {
            yield* Effect.sleep(LOCAL_SERVER_WAIT);
          }
          removeBootShell();
        }),
      ).pipe(Stream.drain);

/** apps/web's appInit: the desktop's boot shell names what it waits for once it has waited a while. */
export const labelBootShell = (label: string): Stream.Stream<never> =>
  Stream.fromEffect(
    Effect.gen(function* () {
      if (!(yield* desktopWithLocalServer)) return;
      const panel = element("boot-shell-progress");
      if (panel !== null) panel.dataset.connecting = label;
    }),
  ).pipe(Stream.drain);
