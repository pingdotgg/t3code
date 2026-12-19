import type { DesktopUpdateState } from "@t3tools/contracts";
import { compareSemverVersions } from "@t3tools/shared/semver";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type * as Electron from "electron";
import { msg } from "gt-i18n";

import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronShell from "../electron/ElectronShell.ts";
import * as ElectronTheme from "../electron/ElectronTheme.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import { m } from "../i18n/messages.ts";
import * as DesktopUpdates from "../updates/DesktopUpdates.ts";
import type { BackendStartupFailure } from "../backend/DesktopBackendManager.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopObservability from "./DesktopObservability.ts";
import * as DesktopState from "./DesktopState.ts";

export function resolveStartupRecoveryReleasesUrl(config: string): string {
  const field = (name: string) =>
    new RegExp(`^${name}:\\s*(['"]?)([a-zA-Z0-9][a-zA-Z0-9._-]*)\\1\\s*$`, "m").exec(config)?.[2];
  const owner = field("owner");
  const repo = field("repo");
  return field("provider") === "github" && owner && repo
    ? `https://github.com/${owner}/${repo}/releases`
    : "https://github.com/Saikrishna1876/t3code/releases";
}
// Buttons are plain links to this host; will-navigate cancels them and runs the action.
const ACTION_ORIGIN = "https://startup-recovery.invalid";

const { logInfo, logWarning } = DesktopObservability.makeComponentLogger(
  "desktop-startup-recovery",
);

export type StartupRecoveryOffer =
  | { readonly _tag: "Checking" }
  | { readonly _tag: "Update"; readonly version: string }
  | { readonly _tag: "Downloading"; readonly version: string; readonly percent: number | null }
  | { readonly _tag: "Releases" }
  | { readonly _tag: "ManagedPolicy" };

const STARTUP_RECOVERY_ACTIONS = ["update", "releases", "copy", "quit"] as const;
type StartupRecoveryAction = (typeof STARTUP_RECOVERY_ACTIONS)[number];

// Even a build that failed before readiness may have migrated the database past the last good version.
function isRecoveryUpdate(update: DesktopUpdateState, version: string) {
  return (
    version !== update.notAppliedVersion &&
    compareSemverVersions(version, update.currentVersion) > 0
  );
}

export function resolveStartupRecoveryOffer(
  update: DesktopUpdateState,
  kind: BackendStartupFailure["kind"],
): StartupRecoveryOffer {
  if (
    update.status === "downloading" &&
    update.availableVersion !== null &&
    isRecoveryUpdate(update, update.availableVersion)
  ) {
    return {
      _tag: "Downloading",
      version: update.availableVersion,
      percent: update.downloadPercent,
    };
  }
  const updateVersion =
    update.downloadedVersion ?? (update.status === "available" ? update.availableVersion : null);
  if (updateVersion !== null && isRecoveryUpdate(update, updateVersion)) {
    return { _tag: "Update", version: updateVersion };
  }
  // A newer release can know a key this one refuses; an older one or the releases page cannot help.
  if (kind === "managed-policy") return { _tag: "ManagedPolicy" };
  if (update.enabled && (update.status === "idle" || update.status === "checking")) {
    return { _tag: "Checking" };
  }
  return { _tag: "Releases" };
}

const escapeHtml = (value: string) =>
  value.replace(
    /[&<>"']/g,
    (char) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char] ?? char,
  );

const actionLink = (action: StartupRecoveryAction, label: string, primary = false) =>
  `<a class="button${primary ? " primary" : ""}" href="${ACTION_ORIGIN}/${action}">${escapeHtml(label)}</a>`;

function describeOffer(offer: StartupRecoveryOffer): { text: string; action: string } {
  switch (offer._tag) {
    case "Checking":
      return { text: m(msg("Checking for a newer version…")), action: "" };
    case "Update":
      return {
        text: m(msg`Version ${{ version: offer.version }} is available. It can contain a fix.`),
        action: actionLink("update", m(msg`Update to ${{ version: offer.version }}`), true),
      };
    case "Downloading":
      return {
        text:
          offer.percent === null
            ? m(msg`Downloading ${{ version: offer.version }}.`)
            : m(
                msg`Downloading ${{ version: offer.version }} (${{ percent: String(Math.floor(offer.percent / 10) * 10) }}%).`,
              ),
        action: "",
      };
    case "Releases":
      return {
        text: m(msg("Check the releases page for updates.")),
        action: actionLink("releases", m(msg("Open releases")), true),
      };
    case "ManagedPolicy":
      return {
        text: m(
          msg(
            "Your organization's managed policy stopped T3 Code from starting. Send the details below to your IT administrator.",
          ),
        ),
        action: "",
      };
  }
}

function buildStartupRecoveryHtml(input: {
  readonly appVersion: string;
  readonly failure: BackendStartupFailure;
  readonly offer: StartupRecoveryOffer;
  readonly logDir: string;
}): string {
  const offer = describeOffer(input.offer);
  const output = input.failure.output.trim();
  const footer =
    input.failure.kind === "incompatible-database"
      ? m(msg`Version ${{ version: input.appVersion }}. Logs: ${{ logDir: input.logDir }}`)
      : m(
          msg`Version ${{ version: input.appVersion }}. T3 Code tries again in the background. Logs: ${{ logDir: input.logDir }}`,
        );
  const title = escapeHtml(m(msg("T3 Code could not start")));
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><title>${title}</title><style>
:root{color-scheme:light dark;--bg:#fff;--fg:#111;--muted:#666;--line:#ddd;--code:#f4f4f4}
@media (prefers-color-scheme:dark){:root{--bg:#000;--fg:#fff;--muted:#999;--line:#333;--code:#111}}
html,body{margin:0;height:100%;background:var(--bg);color:var(--fg)}
body{font:13px/1.5 system-ui,-apple-system,'Segoe UI',sans-serif;padding:28px;box-sizing:border-box;display:flex;flex-direction:column;gap:14px}
h1{font-size:18px;margin:0}p{margin:0}.muted{color:var(--muted)}
.actions{display:flex;gap:8px;flex-wrap:wrap}
.button{color:var(--fg);text-decoration:none;border:1px solid var(--line);border-radius:6px;padding:6px 12px}
.button.primary{background:var(--fg);color:var(--bg);border-color:var(--fg)}
pre{flex:1;min-height:60px;margin:0;overflow:auto;background:var(--code);border:1px solid var(--line);border-radius:6px;padding:10px;font:11px/1.4 ui-monospace,Menlo,Consolas,monospace;white-space:pre-wrap;word-break:break-word}
</style></head><body>
<h1>${title}</h1>
<p>${escapeHtml(input.failure.reason)}</p>
<p>${escapeHtml(offer.text)}</p>
<div class="actions">${offer.action}${actionLink("copy", m(msg("Copy details")))}${actionLink("quit", m(msg({ context: "button, quits the app" })`Quit`))}</div>
<pre>${escapeHtml(output.length > 0 ? output : m(msg("The server wrote no output.")))}</pre>
<p class="muted">${escapeHtml(footer)}</p>
</body></html>`;
}

/** Shows a self-contained error window while the primary backend fails to start, so a broken release still opens. */
export const listen: Effect.Effect<
  void,
  never,
  | DesktopState.DesktopState
  | FileSystem.FileSystem
  | DesktopUpdates.DesktopUpdates
  | DesktopEnvironment.DesktopEnvironment
  | ElectronApp.ElectronApp
  | ElectronShell.ElectronShell
  | ElectronTheme.ElectronTheme
  | ElectronWindow.ElectronWindow
  | Scope.Scope
> = Effect.gen(function* () {
  const { primaryBackendStartup, quitting } = yield* DesktopState.DesktopState;
  const updates = yield* DesktopUpdates.DesktopUpdates;
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const electronApp = yield* ElectronApp.ElectronApp;
  const electronShell = yield* ElectronShell.ElectronShell;
  const electronTheme = yield* ElectronTheme.ElectronTheme;
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  const runFork = Effect.runForkWith(yield* Effect.context<never>());
  const fileSystem = yield* FileSystem.FileSystem;
  const releasesUrl = yield* fileSystem.readFileString(environment.appUpdateYmlPath).pipe(
    Effect.orElseSucceed(() => ""),
    Effect.map(resolveStartupRecoveryReleasesUrl),
  );

  const windowRef = yield* Ref.make(Option.none<Electron.BrowserWindow>());
  const failureRef = yield* Ref.make(Option.none<BackendStartupFailure>());
  const renderedHtmlRef = yield* Ref.make("");
  const checkedRef = yield* Ref.make(false);
  let backendHasStarted = false;
  const { latest, changes: updateChanges } = yield* updates.subscribe;
  const updateStateRef = yield* Ref.make(latest);

  const offer = Effect.all([Ref.get(updateStateRef), Ref.get(failureRef)]).pipe(
    Effect.map(([state, failure]) =>
      resolveStartupRecoveryOffer(state, Option.isSome(failure) ? failure.value.kind : "generic"),
    ),
  );

  const render = Effect.gen(function* () {
    const window = yield* Ref.get(windowRef);
    const failure = yield* Ref.get(failureRef);
    if (Option.isNone(window) || Option.isNone(failure) || window.value.isDestroyed()) return;
    const html = buildStartupRecoveryHtml({
      appVersion: environment.appVersion,
      failure: failure.value,
      offer: yield* offer,
      logDir: environment.logDir,
    });
    if ((yield* Ref.getAndSet(renderedHtmlRef, html)) === html) return;
    void window.value.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
  });

  const runAction = Effect.fn("desktop.startupRecovery.runAction")(function* (
    action: StartupRecoveryAction,
  ) {
    yield* logInfo("startup recovery action", { action });
    const current = yield* offer;
    switch (action) {
      case "update": {
        if (current._tag !== "Update") return;
        let state = yield* updates.getState;
        if (state.downloadedVersion === null) {
          // The download re-checks first, so it can fetch a newer build than the one offered.
          const download = yield* updates.download;
          if (!download.completed) return;
          state = download.state;
        }
        if (state.downloadedVersion !== null && isRecoveryUpdate(state, state.downloadedVersion)) {
          yield* updates.installPrepared(state.downloadedVersion);
        }
        return;
      }
      case "releases":
        yield* electronShell.openExternal(releasesUrl);
        return;
      case "copy": {
        const failure = yield* Ref.get(failureRef);
        if (Option.isNone(failure)) return;
        yield* electronShell.copyText(
          `T3 Code ${environment.appVersion} (${environment.platform} ${environment.processArch}) could not start.\n${failure.value.reason}\n\n${failure.value.output}`,
        );
        return;
      }
      case "quit":
        yield* electronApp.quit;
        return;
    }
  });

  const show = Effect.fn("desktop.startupRecovery.show")(
    function* () {
      if (yield* Ref.get(quitting)) return;
      // A visible boot shell still needs recovery if the backend has never started.
      const main = yield* electronWindow.main;
      if (
        backendHasStarted &&
        !Option.exists(
          yield* Ref.get(failureRef),
          (failure) => failure.kind === "incompatible-database",
        ) &&
        Option.isSome(main) &&
        !main.value.isDestroyed() &&
        main.value.isVisible()
      )
        return;
      const existing = yield* Ref.get(windowRef);
      if (Option.isSome(existing) && !existing.value.isDestroyed()) {
        yield* render;
        yield* electronWindow.reveal(existing.value);
        return;
      }
      const shouldUseDarkColors = yield* electronTheme.shouldUseDarkColors;
      const window = yield* electronWindow.create(
        {
          width: 640,
          height: 480,
          minWidth: 420,
          minHeight: 320,
          show: false,
          title: m(msg("T3 Code could not start")),
          autoHideMenuBar: true,
          backgroundColor: shouldUseDarkColors ? "#000000" : "#ffffff",
          webPreferences: {
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
            javascript: false,
          },
        },
        { auxiliary: true },
      );
      window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
      window.webContents.on("will-navigate", (event, url) => {
        event.preventDefault();
        const action = STARTUP_RECOVERY_ACTIONS.find((name) => url === `${ACTION_ORIGIN}/${name}`);
        if (action !== undefined) runFork(runAction(action));
      });
      window.once("ready-to-show", () => {
        if (!window.isDestroyed()) window.show();
      });
      window.once("closed", () => {
        runFork(
          Ref.set(windowRef, Option.none()).pipe(Effect.andThen(Ref.set(renderedHtmlRef, ""))),
        );
      });
      yield* Ref.set(windowRef, Option.some(window));
      yield* render;
      yield* logInfo("startup recovery window shown");
    },
    Effect.catch((error) =>
      logWarning("could not show startup recovery", { errorTag: error._tag }),
    ),
  );

  const close = Effect.gen(function* () {
    const window = yield* Ref.getAndSet(windowRef, Option.none());
    if (Option.isSome(window) && !window.value.isDestroyed()) window.value.close();
  });

  const closeWhenMainReady = Effect.gen(function* () {
    if ((yield* SubscriptionRef.get(primaryBackendStartup))._tag !== "Ready") return;
    const main = yield* electronWindow.main;
    if (Option.isSome(main) && !main.value.isDestroyed() && main.value.isVisible()) yield* close;
  });

  yield* electronApp.on(
    "browser-window-created",
    (_event: Electron.Event, window: Electron.BrowserWindow) => {
      window.on("show", () => runFork(closeWhenMainReady));
    },
  );

  yield* updateChanges.pipe(
    Stream.runForEach((state) => Ref.set(updateStateRef, state).pipe(Effect.andThen(render))),
    Effect.forkScoped,
  );

  yield* SubscriptionRef.changes(primaryBackendStartup).pipe(
    Stream.runForEach(
      Effect.fn("desktop.startupRecovery.onStartupChange")(function* (startup) {
        if (startup._tag === "Ready") {
          backendHasStarted = true;
          yield* Ref.set(failureRef, Option.none());
          yield* closeWhenMainReady;
          return;
        }
        if (startup._tag !== "Failing") return;
        // Keep the first crash details, but replace them if a retry found a specific refusal.
        const previous = yield* Ref.get(failureRef);
        if (
          Option.isSome(previous) &&
          (startup.kind === "generic" || previous.value.kind === startup.kind)
        )
          return;
        const { _tag, ...failure } = startup;
        yield* Ref.set(failureRef, Option.some(failure));
        // The backend manager already logs each failure's reason.
        yield* logWarning("primary backend failing to start");
        yield* show();
        if (!(yield* Ref.getAndSet(checkedRef, true))) {
          yield* updates.check("startup-recovery").pipe(Effect.forkScoped);
        }
      }),
    ),
    Effect.catchCause((cause) =>
      Effect.logWarning("startup recovery stopped", cause).pipe(
        Effect.annotateLogs({ component: "desktop-startup-recovery" }),
      ),
    ),
    Effect.forkScoped,
  );

  // macOS keeps running with no windows; the Dock icon must bring the error back.
  yield* electronApp.on("activate", () => {
    runFork(
      Ref.get(failureRef).pipe(
        Effect.flatMap((failure) => (Option.isSome(failure) ? show() : Effect.void)),
      ),
    );
  });
});
