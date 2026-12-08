import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  isLocalLoopbackHost,
  isPrivateNetworkHost,
  isSharedAddressSpaceHost,
  isTailnetHost,
  isWildcardHost,
} from "@t3tools/shared/hostClassification";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FiberHandle from "effect/FiberHandle";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";

import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import type { DesktopFrontendSource } from "../electron/ElectronProtocol.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronDialog from "../electron/ElectronDialog.ts";
import { m } from "../i18n/messages.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopWindow from "../window/DesktopWindow.ts";

const ARGUMENT_PREFIX = "--custom-frontend=";

export class DesktopCustomFrontendInvalidError extends Schema.TaggedError<DesktopCustomFrontendInvalidError>()(
  "DesktopCustomFrontendInvalidError",
  { value: Schema.String, reason: Schema.String },
) {
  override get message(): string {
    return `Cannot use "${this.value}" as the frontend. ${this.reason}`;
  }
}

/** Tailscale traffic is encrypted and loopback never leaves the machine; other plain http can be altered in transit. */
export function isUnencryptedNetworkUrl(origin: URL): boolean {
  return (
    origin.protocol === "http:" &&
    !isLocalLoopbackHost(origin.hostname) &&
    !isTailnetHost(origin.hostname) &&
    !isSharedAddressSpaceHost(origin.hostname)
  );
}

/** Accepts an http(s) dev server on this device, LAN, or tailnet, or an absolute (or `~/`) directory. */
export function parseCustomFrontend(
  value: string,
  path: Path.Path,
  homeDirectory?: string,
): DesktopFrontendSource | DesktopCustomFrontendInvalidError {
  if (/^https?:\/\//i.test(value)) {
    const url = URL.canParse(value) ? new URL(value) : null;
    if (url === null) {
      return new DesktopCustomFrontendInvalidError({
        value,
        reason: m(msg("This is not a valid URL.")),
      });
    }
    if (
      url.port === "0" ||
      isWildcardHost(url.hostname) ||
      (!isPrivateNetworkHost(url.hostname) && !url.hostname.endsWith(".lan"))
    ) {
      return new DesktopCustomFrontendInvalidError({
        value,
        reason: m(msg("Use a development server on this device, your LAN, or your tailnet.")),
      });
    }
    return { _tag: "DevServer", origin: new URL(url.origin) };
  }
  const expanded =
    homeDirectory !== undefined && /^~[\\/]/.test(value)
      ? path.join(homeDirectory, value.slice(2))
      : value;
  if (!path.isAbsolute(expanded)) {
    return new DesktopCustomFrontendInvalidError({
      value,
      reason: m(msg("Use an absolute folder path or an http:// or https:// URL.")),
    });
  }
  return { _tag: "Directory", path: path.resolve(expanded) };
}

/** `--custom-frontend=<dir|url>` switches; `--custom-frontend=bundled` switches back. */
function readCustomFrontendArgument(
  argv: ReadonlyArray<string>,
): { readonly value: string | null } | null {
  const argument = argv.findLast((value) => value.startsWith(ARGUMENT_PREFIX));
  if (argument === undefined) return null;
  const value = argument.slice(ARGUMENT_PREFIX.length).trim();
  return { value: value === "" || value === "bundled" ? null : value };
}

export class DesktopCustomFrontend extends Context.Service<
  DesktopCustomFrontend,
  {
    /** Synchronous so the protocol handler can read it per request. */
    readonly current: () => DesktopFrontendSource | null;
    /** Applies the saved choice and launch arguments, then follows later launches' arguments. */
    readonly start: Effect.Effect<void, never, Scope.Scope>;
    /** Runs `listener` after each switch, until the scope closes. */
    readonly onChange: (listener: () => void) => Effect.Effect<void, never, Scope.Scope>;
    readonly set: (
      value: string | null,
    ) => Effect.Effect<
      void,
      DesktopCustomFrontendInvalidError | DesktopAppSettings.DesktopSettingsWriteError
    >;
  }
>()("@t3tools/desktop/app/DesktopCustomFrontend") {}

const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const settings = yield* DesktopAppSettings.DesktopAppSettings;
  const desktopWindow = yield* DesktopWindow.DesktopWindow;
  const electronApp = yield* ElectronApp.ElectronApp;
  const electronDialog = yield* ElectronDialog.ElectronDialog;
  const watcher = yield* FiberHandle.make<void>();
  const context = yield* Effect.context<never>();
  const runFork = Effect.runForkWith(context);

  let current: DesktopFrontendSource | null = null;
  const listeners = new Set<() => void>();

  const reloadMain = desktopWindow.runMainContentsCommand("forceReload");

  const hasContainedIndex = Effect.fn("desktop.customFrontend.hasContainedIndex")(
    function* (directory: string) {
      const root = yield* fileSystem.realPath(directory);
      const resolved = yield* fileSystem.realPath(path.join(root, "index.html"));
      return (
        resolved.startsWith(root + path.sep) && (yield* fileSystem.stat(resolved)).type === "File"
      );
    },
    Effect.orElseSucceed(() => false),
  );

  // A build empties the folder first; reload once index.html is back and writes have settled.
  const watchDirectory = (directory: string) =>
    fileSystem.watch(directory, { recursive: true }).pipe(
      Stream.debounce("300 millis"),
      Stream.filterEffect(() => hasContainedIndex(directory)),
      Stream.runForEach(() => reloadMain),
      Effect.catchCause((cause) =>
        Effect.logWarning("Stopped watching the custom frontend folder", cause),
      ),
    );

  const apply = Effect.fn("desktop.customFrontend.apply")(function* (
    source: DesktopFrontendSource | null,
  ) {
    current = source;
    for (const listener of listeners) listener();
    yield* FiberHandle.clear(watcher);
    if (source?._tag === "Directory") {
      yield* FiberHandle.run(watcher, watchDirectory(source.path));
    }
  });

  const set = Effect.fn("desktop.customFrontend.set")(function* (value: string | null) {
    let source: DesktopFrontendSource | null = null;
    if (value !== null) {
      const parsed = parseCustomFrontend(value, path, environment.homeDirectory);
      if (parsed._tag === "DesktopCustomFrontendInvalidError") return yield* parsed;
      if (parsed._tag === "Directory") {
        const canonical = yield* fileSystem.realPath(parsed.path).pipe(Effect.option);
        const stat =
          canonical._tag === "Some"
            ? yield* fileSystem.stat(canonical.value).pipe(Effect.option)
            : canonical;
        if (canonical._tag === "None" || stat._tag === "None" || stat.value.type !== "Directory") {
          return yield* new DesktopCustomFrontendInvalidError({
            value,
            reason: m(msg("This folder does not exist.")),
          });
        }
        source = { _tag: "Directory", path: canonical.value };
      } else {
        source = parsed;
      }
    }
    yield* settings.setCustomFrontend(
      source === null ? null : source._tag === "Directory" ? source.path : source.origin.href,
    );
    yield* apply(source);
    yield* reloadMain;
  });

  const setFromArguments = (argv: ReadonlyArray<string>) => {
    const requested = readCustomFrontendArgument(argv);
    if (requested === null) return Effect.void;
    return set(requested.value).pipe(
      Effect.catchTags({
        DesktopCustomFrontendInvalidError: (error) =>
          electronDialog
            .showMessageBox({
              type: "warning",
              title: m(msg("Custom frontend")),
              message: m(msg("Could not use this as the frontend.")),
              detail: `${error.value}\n\n${error.reason}`,
              buttons: [m(msg("OK"))],
            })
            .pipe(Effect.asVoid),
      }),
      Effect.catchCause((cause) => Effect.logWarning("Could not switch the frontend", cause)),
    );
  };

  const start = Effect.gen(function* () {
    const saved = (yield* settings.get).customFrontend;
    if (saved !== null) {
      const parsed = parseCustomFrontend(saved, path, environment.homeDirectory);
      // A saved folder that is missing right now still applies: its page explains how to recover.
      if (parsed._tag === "DesktopCustomFrontendInvalidError") {
        yield* Effect.logWarning(parsed.message);
      } else {
        yield* apply(parsed);
      }
    }
    yield* setFromArguments(yield* HostProcess.Arguments);
    yield* electronApp.on("second-instance", (_event: unknown, argv: readonly string[]) => {
      runFork(setFromArguments(argv));
    });
  }).pipe(Effect.withSpan("desktop.customFrontend.start"));

  const onChange = (listener: () => void) =>
    Effect.acquireRelease(
      Effect.sync(() => listeners.add(listener)),
      () => Effect.sync(() => listeners.delete(listener)),
    ).pipe(Effect.asVoid);

  return DesktopCustomFrontend.of({ current: () => current, start, onChange, set });
});

export const layer = Layer.effect(DesktopCustomFrontend, make);
