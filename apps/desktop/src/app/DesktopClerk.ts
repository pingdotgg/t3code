import { createClerkBridge } from "@clerk/electron";
import * as NodeURL from "node:url";
import { storage } from "@clerk/electron/storage";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import { msg } from "gt-i18n";

import { codexAuthDeliveryUrl, readCodexAuthHandoff } from "@t3tools/shared/codexAuthHandoff";
import { receiveCodexAuthCallback, CodexAuthCallbackError } from "./CodexAuthCallback.ts";
import * as ElectronDialog from "../electron/ElectronDialog.ts";
import * as ElectronShell from "../electron/ElectronShell.ts";
import { applyLanguage, m } from "../i18n/messages.ts";
import * as DesktopClientSettings from "../settings/DesktopClientSettings.ts";
import { providerAuthReturnUrl } from "@t3tools/shared/providerAuthReturnUrl";
import { promptLinkAppPath } from "@t3tools/shared/promptLinks";
import { readPairingAppLink } from "@t3tools/shared/remote";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { clerkFrontendApiHostnameFromPublishableKey } from "@t3tools/shared/relayAuth";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronProtocol from "../electron/ElectronProtocol.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopUserData from "./DesktopUserData.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopWebLinks from "./DesktopWebLinks.ts";

declare const __T3CODE_BUILD_CLERK_PUBLISHABLE_KEY__: string | undefined;

export class DesktopClerkBridgeInitializationError extends Schema.TaggedError<DesktopClerkBridgeInitializationError>()(
  "DesktopClerkBridgeInitializationError",
  {
    stateDir: Schema.String,
    isDevelopment: Schema.Boolean,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to initialize the desktop Clerk bridge for state directory "${this.stateDir}" (development: ${this.isDevelopment}).`;
  }
}

export class DesktopClerkBridgeCleanupError extends Schema.TaggedError<DesktopClerkBridgeCleanupError>()(
  "DesktopClerkBridgeCleanupError",
  {
    stateDir: Schema.String,
    isDevelopment: Schema.Boolean,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to clean up the desktop Clerk bridge for state directory "${this.stateDir}" (development: ${this.isDevelopment}).`;
  }
}

export class DesktopClerk extends Context.Service<
  DesktopClerk,
  {
    readonly configure: Effect.Effect<
      void,
      never,
      | ElectronApp.ElectronApp
      | ElectronWindow.ElectronWindow
      | DesktopWebLinks.DesktopWebLinks
      | Scope.Scope
    >;
  }
>()("@t3tools/desktop/app/DesktopClerk") {}

function resolveDesktopClerkFrontendApiHostname(
  publishableKey: string | undefined,
): string | undefined {
  const normalizedKey = publishableKey?.trim();
  if (!normalizedKey) return undefined;

  try {
    return clerkFrontendApiHostnameFromPublishableKey(normalizedKey);
  } catch {
    return undefined;
  }
}

export const desktopClerkFrontendApiHostname = resolveDesktopClerkFrontendApiHostname(
  typeof __T3CODE_BUILD_CLERK_PUBLISHABLE_KEY__ === "undefined"
    ? undefined
    : __T3CODE_BUILD_CLERK_PUBLISHABLE_KEY__,
);

const INSTANCE_OWNER_FILE = "instance-owner.json";

const SingleInstanceOwner = Schema.Struct({
  pid: Schema.Int,
  stageLabel: Schema.Literals(["Dev", "Beta", "Nightly"]),
  displayName: Schema.String,
});
const SingleInstanceOwnerJson = Schema.fromJsonString(SingleInstanceOwner);
const decodeSingleInstanceOwner = Schema.decodeUnknownOption(SingleInstanceOwnerJson);
const encodeSingleInstanceOwner = Schema.encodeUnknownOption(SingleInstanceOwnerJson);

const isSuppressReveal = Schema.is(Schema.Struct({ suppressReveal: Schema.Literal(true) }));
const decodeLegacyRuntime = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      pid: Schema.Int,
      serviceManaged: Schema.optional(Schema.Boolean),
      serverVersion: Schema.optional(Schema.String),
    }),
  ),
);

const isProcessAlive = (pid: number) => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "EPERM";
  }
};

const hasForwardedLaunchLink = (argv: readonly string[], isDevelopment: boolean) => {
  const origin = `${ElectronProtocol.getDesktopScheme(isDevelopment)}://app/`;
  return argv.some(
    (v) =>
      readCodexAuthHandoff(v, isDevelopment) != null ||
      providerAuthReturnUrl(v)?.startsWith(origin) === true ||
      promptLinkAppPath(v) !== null ||
      readPairingAppLink(v) !== null ||
      DesktopWebLinks.isWebLink(v),
  );
};

const acquireInstanceOwnerRecord = Effect.fn("desktop.clerk.acquireInstanceOwnerRecord")(function* (
  userDataPath: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const ownerPath = path.join(userDataPath, INSTANCE_OWNER_FILE);
  const encoded = encodeSingleInstanceOwner({
    pid: process.pid,
    stageLabel: environment.branding.stageLabel,
    displayName: environment.displayName,
  });
  if (Option.isNone(encoded)) return;
  yield* Effect.acquireRelease(
    fileSystem
      .makeDirectory(userDataPath, { recursive: true })
      .pipe(Effect.andThen(fileSystem.writeFileString(ownerPath, encoded.value)), Effect.ignore),
    () =>
      fileSystem.readFileString(ownerPath).pipe(
        Effect.option,
        Effect.map(Option.flatMap(decodeSingleInstanceOwner)),
        Effect.flatMap((owner) =>
          Option.isSome(owner) && owner.value.pid === process.pid
            ? fileSystem.remove(ownerPath, { force: true }).pipe(Effect.ignore)
            : Effect.void,
        ),
      ),
  );
});

function createDesktopClerkBridge(tokenDirectory: string, isDevelopment: boolean) {
  return createClerkBridge({
    storage: storage({ path: tokenDirectory }),
    manageSingleInstanceLock: false,
    passkeys: true,
    renderer: {
      scheme: ElectronProtocol.getDesktopScheme(isDevelopment),
      host: ElectronProtocol.DESKTOP_HOST,
    },
  });
}

/** @public */
export const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const electronApp = yield* ElectronApp.ElectronApp;
  const shell = yield* ElectronShell.ElectronShell;
  const path = yield* Path.Path;

  // Must not yield: the bridge registers a scheme Electron rejects once ready.
  const userDataPath = yield* DesktopUserData.resolveUserDataPath(environment);
  yield* electronApp.setPath("userData", userDataPath);

  const fs = yield* FileSystem.FileSystem;
  const args = yield* HostProcess.Arguments;
  const recordedOwner = hasForwardedLaunchLink(args, environment.isDevelopment)
    ? Option.none()
    : Option.flatMap(
        yield* fs.readFileString(path.join(userDataPath, INSTANCE_OWNER_FILE)).pipe(Effect.option),
        decodeSingleInstanceOwner,
      ).pipe(
        Option.filter((o) => isProcessAlive(o.pid)),
        Option.map(({ stageLabel, displayName }) => ({ stageLabel, displayName })),
      );
  // Older builds only write server-runtime.json.
  const owner =
    Option.isSome(recordedOwner) || hasForwardedLaunchLink(args, environment.isDevelopment)
      ? recordedOwner
      : Option.flatMap(
          yield* fs
            .readFileString(path.join(environment.stateDir, "server-runtime.json"))
            .pipe(Effect.option),
          decodeLegacyRuntime,
        ).pipe(
          Option.flatMap((o) => {
            const appVersion = o.serverVersion?.trim();
            if (o.serviceManaged || !isProcessAlive(o.pid) || !appVersion) return Option.none();
            const { stageLabel, displayName } = DesktopEnvironment.resolveDesktopAppBranding({
              isDevelopment: environment.isDevelopment,
              appVersion,
            });
            return Option.some({ stageLabel, displayName });
          }),
        );
  const conflictOwner = owner.pipe(
    Option.filter((o) => o.stageLabel !== environment.branding.stageLabel),
  );
  const lockData = Option.isSome(conflictOwner) ? { suppressReveal: true } : undefined;
  // Clerk skips the profile lock on macOS. Interrupt before runtime construction because quit is asynchronous.
  if (!(yield* electronApp.requestSingleInstanceLock(lockData))) {
    if (Option.isSome(conflictOwner)) {
      // Before ready, Linux prints an error box to stderr instead of showing it.
      yield* electronApp.whenReady.pipe(Effect.ignore);
      const saved = yield* DesktopClientSettings.readClientSettings(
        fs,
        environment.clientSettingsPath,
      ).pipe(Effect.orElseSucceed(Option.none));
      if (Option.isSome(saved)) yield* applyLanguage(saved.value.language);
      const runningApp = conflictOwner.value.displayName;
      yield* (yield* ElectronDialog.ElectronDialog).showErrorBox(
        m(msg`${{ runningApp }} is already running`),
        m(msg`Quit ${{ runningApp }} before opening ${{ requestedApp: environment.displayName }}.`),
      );
    }
    yield* electronApp.quit;
    return yield* Effect.interrupt;
  }
  yield* acquireInstanceOwnerRecord(userDataPath);
  // Chromium opens these caches at the first event-loop turn, before ready.
  yield* DesktopUserData.clearStaleGpuCaches({
    userDataPath,
    electronVersion: process.versions.electron,
  });

  const pendingSecondInstances: Array<readonly string[]> = [];
  let handleSecondInstance = (argv: readonly string[]) => {
    pendingSecondInstances.push(argv);
  };
  yield* electronApp.on(
    "second-instance",
    (_event: unknown, argv: readonly string[], _cwd?: string, data?: unknown) => {
      // Another build channel is showing its conflict dialog; revealing this window would cover it.
      if (isSuppressReveal(data) && !hasForwardedLaunchLink(argv, environment.isDevelopment))
        return;
      handleSecondInstance(argv);
    },
  );
  // macOS hands a launch link to open-url, which can fire before configure runs.
  const pendingOpenUrls: Array<string> = [];
  let handleOpenUrl = (url: string) => {
    pendingOpenUrls.push(url);
    return true;
  };
  yield* electronApp.on("open-url", (event: { preventDefault: () => void }, url: string) => {
    if (handleOpenUrl(url)) event.preventDefault();
  });

  yield* Effect.acquireRelease(
    Effect.try({
      try: () =>
        createDesktopClerkBridge(
          path.resolve(environment.stateDir, "clerk"),
          environment.isDevelopment,
        ),
      catch: (cause) =>
        new DesktopClerkBridgeInitializationError({
          stateDir: environment.stateDir,
          isDevelopment: environment.isDevelopment,
          cause,
        }),
    }),
    (bridge) =>
      Effect.try({
        try: () => bridge.cleanup(),
        catch: (cause) =>
          new DesktopClerkBridgeCleanupError({
            stateDir: environment.stateDir,
            isDevelopment: environment.isDevelopment,
            cause,
          }),
      }).pipe(Effect.orDie),
  );

  return DesktopClerk.of({
    configure: Effect.gen(function* () {
      const electronApp = yield* ElectronApp.ElectronApp;
      const electronWindow = yield* ElectronWindow.ElectronWindow;
      const webLinks = yield* DesktopWebLinks.DesktopWebLinks;
      const context = yield* Effect.context<ElectronWindow.ElectronWindow>();
      const runPromise = Effect.runPromiseWith(context);

      const startProviderAuthHandoff = (value: string | undefined) => {
        if (!value) return false;
        const request = readCodexAuthHandoff(value, environment.isDevelopment);
        if (!request) return false;
        void runPromise(
          Effect.gen(function* () {
            yield* electronApp.whenReady;
            yield* Effect.tryPromise({
              try: (signal) =>
                receiveCodexAuthCallback(
                  request.authorizationUrl,
                  (url) => runPromise(shell.openExternal(url)),
                  (callbackUrl) => codexAuthDeliveryUrl(request, callbackUrl),
                  signal,
                ),
              catch: () =>
                new CodexAuthCallbackError({
                  detail:
                    "Could not receive hosted web ChatGPT sign-in. Retry or use the redirect URL in the web app.",
                }),
            });
          }).pipe(
            Effect.catch(() => Effect.logWarning("Could not complete ChatGPT desktop handoff.")),
          ),
        );
        return true;
      };
      const resumeProviderAuth = (value: string | undefined) => {
        const destination = providerAuthReturnUrl(value);
        const expectedOrigin = `${ElectronProtocol.getDesktopScheme(environment.isDevelopment)}://app`;
        if (!destination?.startsWith(`${expectedOrigin}/`)) return false;
        void runPromise(
          Effect.gen(function* () {
            const mainWindow = yield* electronWindow.currentMainOrFirst;
            if (Option.isNone(mainWindow)) return;
            yield* Effect.promise(() => mainWindow.value.loadURL(destination));
            yield* electronWindow.reveal(mainWindow.value);
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Could not return to provider setup", cause),
            ),
          ),
        );
        return true;
      };
      const openAppLink = (value: string | undefined) => {
        if (!value || (promptLinkAppPath(value) === null && readPairingAppLink(value) === null))
          return false;
        void runPromise(webLinks.receive(value));
        return true;
      };
      const args = yield* HostProcess.Arguments;
      args.some((value) => startProviderAuthHandoff(value) || openAppLink(value));
      const openWebLink = (url: string) => {
        if (!DesktopWebLinks.isWebLink(url)) return false;
        void runPromise(webLinks.receive(url));
        return true;
      };
      handleOpenUrl = (url) =>
        startProviderAuthHandoff(url) ||
        resumeProviderAuth(url) ||
        openWebLink(url) ||
        openAppLink(url);
      for (const url of pendingOpenUrls.splice(0)) handleOpenUrl(url);
      yield* electronApp.on("open-file", (event: { preventDefault: () => void }, path: string) => {
        if (!DesktopWebLinks.isWebPageFile(path)) return;
        event.preventDefault();
        void runPromise(webLinks.receive(NodeURL.pathToFileURL(path).href));
      });
      handleSecondInstance = (argv) => {
        if (
          argv?.some(
            (value) =>
              startProviderAuthHandoff(value) || resumeProviderAuth(value) || openAppLink(value),
          )
        )
          return;
        void runPromise(
          Effect.gen(function* () {
            const mainWindow = yield* electronWindow.currentMainOrFirst;
            if (Option.isSome(mainWindow)) yield* electronWindow.reveal(mainWindow.value);
          }),
        );
      };
      for (const argv of pendingSecondInstances.splice(0)) handleSecondInstance(argv);
    }).pipe(Effect.withSpan("desktop.clerk.configure")),
  });
});

export const layer = Layer.effect(DesktopClerk, make);
