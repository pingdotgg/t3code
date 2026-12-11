import { DesktopThemeSchema, type DesktopTheme } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import * as Electron from "electron";

import type { LinuxColorScheme } from "./LinuxColorScheme.ts";

export class ElectronThemeSetSourceError extends Schema.TaggedError<ElectronThemeSetSourceError>()(
  "ElectronThemeSetSourceError",
  {
    source: DesktopThemeSchema,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to set the Electron theme source to ${this.source}.`;
  }
}

export class ElectronTheme extends Context.Service<
  ElectronTheme,
  {
    readonly shouldUseDarkColors: Effect.Effect<boolean>;
    readonly setSource: (theme: DesktopTheme) => Effect.Effect<void, ElectronThemeSetSourceError>;
    readonly onUpdated: (listener: () => void) => Effect.Effect<void, never, Scope.Scope>;
  }
>()("@t3tools/desktop/electron/ElectronTheme") {}

type WatchSystemColorScheme = (onChange: (scheme: LinuxColorScheme) => void) => {
  readonly stop: () => void;
};

const LINUX_COLOR_SCHEME_WATCH_DELAY = Duration.seconds(5);

const makeTheme = Effect.fn("ElectronTheme.make")(function* (
  attachSystemColorScheme:
    | ((onChange: (scheme: LinuxColorScheme) => void) => Effect.Effect<void, never, Scope.Scope>)
    | undefined,
) {
  let source: DesktopTheme = Electron.nativeTheme.themeSource;
  let systemScheme: LinuxColorScheme = null;
  // On Linux, Electron reads the desktop color scheme once and then ignores the settings
  // portal (electron/electron#48736), so "system" is resolved from the portal directly.
  const apply = () => {
    Electron.nativeTheme.themeSource = source === "system" ? (systemScheme ?? source) : source;
  };

  if (attachSystemColorScheme) {
    yield* attachSystemColorScheme((scheme) => {
      systemScheme = scheme;
      apply();
    });
  }

  return ElectronTheme.of({
    shouldUseDarkColors: Effect.sync(() => Electron.nativeTheme.shouldUseDarkColors),
    setSource: Effect.fn("ElectronTheme.setSource")(function (theme) {
      return Effect.try({
        try: () => {
          source = theme;
          apply();
        },
        catch: (cause) => new ElectronThemeSetSourceError({ source: theme, cause }),
      });
    }),
    onUpdated: Effect.fn("ElectronTheme.onUpdated")(function (listener) {
      return Effect.acquireRelease(
        Effect.suspend(() => {
          Electron.nativeTheme.on("updated", listener);
          return Effect.void;
        }),
        () =>
          Effect.suspend(() => {
            Electron.nativeTheme.removeListener("updated", listener);
            return Effect.void;
          }),
      );
    }),
  });
});

export const makeWith = (watchSystemColorScheme: WatchSystemColorScheme | undefined) =>
  makeTheme(
    watchSystemColorScheme
      ? (onChange: (scheme: LinuxColorScheme) => void) =>
          Effect.acquireRelease(
            Effect.sync(() => {
              try {
                return watchSystemColorScheme(onChange);
              } catch {
                return undefined;
              }
            }),
            (watcher) => Effect.sync(() => watcher?.stop()),
          ).pipe(Effect.asVoid)
      : undefined,
  );

// Electron already reads the initial color scheme at startup; deferring the D-Bus portal watcher
// keeps dbus-next module initialization and session-bus RPCs out of pre-ready main boot.
const attachDeferredLinuxColorScheme = Effect.fnUntraced(function* (
  onChange: (scheme: LinuxColorScheme) => void,
) {
  const scope = yield* Scope.Scope;
  yield* Effect.sleep(LINUX_COLOR_SCHEME_WATCH_DELAY).pipe(
    Effect.andThen(Effect.promise(() => import("./LinuxColorScheme.ts").catch(() => undefined))),
    Effect.flatMap((module) => {
      if (module === undefined) return Effect.void;
      return Effect.acquireRelease(
        Effect.sync(() => {
          try {
            return module.watchLinuxColorScheme(onChange);
          } catch {
            return undefined;
          }
        }),
        (watcher) => Effect.sync(() => watcher?.stop()),
      ).pipe(Scope.provide(scope), Effect.asVoid);
    }),
    Effect.forkScoped,
  );
});

/** @public */
export const make = Effect.gen(function* () {
  const platform = yield* HostProcess.Platform;
  return yield* makeTheme(platform === "linux" ? attachDeferredLinuxColorScheme : undefined);
});

export const layer = Layer.effect(ElectronTheme, make);
