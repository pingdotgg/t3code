// oxlint-disable effecttsgo/node-builtin-import -- The install script must outlive this app's quit, so it runs as a plain child process.
/**
 * DesktopTheHubBridge - moves this install to The Hub. macOS won't update an app to one with
 * another bundle id, so once The Hub is released this asks to install it beside this app with
 * the bundled install-the-hub.sh, then quits. The Hub moves the data and removes this app.
 *
 * @module DesktopTheHubBridge
 */
import * as NodeChildProcess from "node:child_process";

import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";
import { msg } from "gt-i18n";

import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopObservability from "../app/DesktopObservability.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronDialog from "../electron/ElectronDialog.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import { m } from "../i18n/messages.ts";
import * as DesktopTheHubRelease from "./DesktopTheHubRelease.ts";
import * as DesktopUpdates from "./DesktopUpdates.ts";
import type { TheHubRelease } from "./theHubRelease.ts";

export class DesktopTheHubBridge extends Context.Service<
  DesktopTheHubBridge,
  {
    /** Looks for The Hub now and every 30 minutes, and asks unless "Later" was chosen recently. */
    readonly start: Effect.Effect<void, never, Scope.Scope>;
    /** Asks now, whatever "Later" said: Settings → Updates and the app menu. Returns at once. */
    readonly offer: Effect.Effect<void>;
  }
>()("@t3tools/desktop/updates/DesktopTheHubBridge") {}

const { logInfo, logError } = DesktopObservability.makeComponentLogger("desktop-the-hub");

const POLL_INTERVAL = "30 minutes";
const LATER_MILLIS = 24 * 60 * 60 * 1000;

interface ScriptResult {
  readonly code: number | null;
  readonly lastError: string;
}

const runInstallScript = (script: string, args: ReadonlyArray<string>) =>
  Effect.callback<ScriptResult>((resume) => {
    let lastError = "";
    let lastLine = "";
    let pending = "";
    const child = NodeChildProcess.spawn("/bin/bash", [script, ...args], {
      stdio: ["ignore", "ignore", "pipe"],
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      const lines = (pending + chunk).split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) {
        if (line.trim() === "") continue;
        lastLine = line;
        if (line.startsWith("install-the-hub: error: ")) lastError = line.slice(24);
      }
    });
    child.on("error", (error) => resume(Effect.succeed({ code: null, lastError: error.message })));
    // `exit`, not `close`: the launched app may hold inherited pipes open.
    child.on("exit", (code) =>
      resume(Effect.succeed({ code, lastError: lastError || pending || lastLine })),
    );
  });

const make = Effect.gen(function* () {
  const theHubRelease = yield* DesktopTheHubRelease.DesktopTheHubRelease;
  const updates = yield* DesktopUpdates.DesktopUpdates;
  const dialog = yield* ElectronDialog.ElectronDialog;
  const electronApp = yield* ElectronApp.ElectronApp;
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const config = yield* DesktopConfig.DesktopConfig;
  const electronWindow = yield* ElectronWindow.ElectronWindow;

  const legacyApp =
    environment.platform === "darwin"
      ? // <App>.app/Contents/MacOS/<executable>
        environment.path.resolve(process.execPath, "..", "..", "..")
      : Option.getOrUndefined(config.appImagePath);
  const script = environment.path.join(environment.resourcesPath, "the-hub", "install-the-hub.sh");

  const busyRef = yield* Ref.make(false);
  const laterUntilRef = yield* Ref.make(0);

  const install = Effect.fn("desktop.theHub.install")(function* (release: TheHubRelease) {
    if (legacyApp === undefined) return;
    yield* logInfo("installing The Hub", { version: release.version });
    yield* updates.setTheHubInstalling(true);
    const result = yield* runInstallScript(script, [
      "--version",
      release.version,
      "--legacy-pid",
      String(process.pid),
      "--legacy-app",
      legacyApp,
    ]);
    if (result.code === 0) {
      yield* logInfo("The Hub is running; quitting", { version: release.version });
      return yield* electronApp.quit;
    }
    yield* updates.setTheHubInstalling(false);
    yield* logError("could not install The Hub", { code: result.code, error: result.lastError });
    yield* dialog
      .showMessageBox(
        {
          type: "error",
          title: m(msg("Couldn't install The Hub")),
          message: m(msg("Couldn't install The Hub")),
          detail: result.lastError,
          buttons: [m(msg("OK"))],
        },
        Option.getOrUndefined(yield* electronWindow.currentMainOrFirst),
      )
      .pipe(Effect.ignore);
  });

  const ask = Effect.fn("desktop.theHub.ask")(function* (release: TheHubRelease) {
    // Owned by the window, so it can't fall behind it and leave later requests waiting.
    const { response } = yield* dialog.showMessageBox(
      {
        type: "info",
        title: m(msg("TruHub is now The Hub")),
        message: m(msg("TruHub is now The Hub. Install The Hub now?")),
        detail: m(msg("Your threads, settings and sign-ins move over.")),
        buttons: [m(msg("Install now")), m(msg("Later"))],
        defaultId: 0,
        cancelId: 1,
      },
      Option.getOrUndefined(yield* electronWindow.currentMainOrFirst),
    );
    if (response === 0) return yield* install(release);
    yield* Ref.set(laterUntilRef, (yield* Clock.currentTimeMillis) + LATER_MILLIS);
  });

  // One dialog or install at a time; a second request while one is open does nothing.
  const askOnce = Effect.fn("desktop.theHub.askOnce")(function* (release: TheHubRelease) {
    if (yield* Ref.getAndSet(busyRef, true)) return;
    yield* ask(release).pipe(
      Effect.catchCause((cause) => logError("The Hub prompt failed", { cause })),
      Effect.ensuring(Ref.set(busyRef, false)),
    );
  });

  const poll = Effect.gen(function* () {
    const release = yield* theHubRelease.refresh;
    if (Option.isNone(release)) return;
    // Marks Settings → Updates and stops the TruHub feed.
    yield* updates.check("the-hub");
    if ((yield* Clock.currentTimeMillis) < (yield* Ref.get(laterUntilRef))) return;
    yield* askOnce(release.value);
  });

  const enabled =
    theHubRelease.enabled &&
    legacyApp !== undefined &&
    // Off where an administrator or the environment turned updates off.
    Option.isNone(yield* updates.disabledReason);

  return DesktopTheHubBridge.of({
    start: enabled
      ? poll.pipe(
          Effect.andThen(Effect.sleep(POLL_INTERVAL)),
          Effect.forever,
          Effect.forkScoped,
          Effect.asVoid,
        )
      : Effect.void,
    offer: enabled
      ? theHubRelease.latest.pipe(
          Effect.flatMap(Option.match({ onNone: () => Effect.void, onSome: askOnce })),
          Effect.forkDetach,
          Effect.asVoid,
        )
      : Effect.void,
  });
});

export const layer = Layer.effect(DesktopTheHubBridge, make);

/** Tests, and anything that never moves to The Hub. */
export const layerNone = Layer.succeed(
  DesktopTheHubBridge,
  DesktopTheHubBridge.of({ start: Effect.void, offer: Effect.void }),
);
