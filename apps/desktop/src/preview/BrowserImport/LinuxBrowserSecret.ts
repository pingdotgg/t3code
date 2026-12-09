import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";

export const LinuxBrowserSecretPath = Context.Reference<string | undefined>(
  "@t3tools/desktop/preview/BrowserImport/LinuxBrowserSecretPath",
  { defaultValue: () => undefined },
);

const LinuxBrowserSecretPathResolver = Context.Reference<
  Effect.Effect<string | undefined> | undefined
>("@t3tools/desktop/preview/BrowserImport/LinuxBrowserSecretPathResolver", {
  defaultValue: () => undefined,
});

export const resolveLinuxBrowserSecretPath: Effect.Effect<string | undefined> = Effect.gen(
  function* () {
    const explicit = yield* LinuxBrowserSecretPath;
    if (explicit !== undefined) return explicit;
    const resolver = yield* LinuxBrowserSecretPathResolver;
    return resolver === undefined ? undefined : yield* resolver;
  },
);

export const layer = Layer.effect(
  LinuxBrowserSecretPathResolver,
  Effect.gen(function* () {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    if (environment.platform !== "linux") return undefined;
    const fileSystem = yield* FileSystem.FileSystem;
    // Defer helper binary filesystem probes until the first Linux browser-import secret read so
    // layer construction stays off the pre-ready startup path.
    return yield* Effect.cached(
      Effect.gen(function* () {
        const relative = environment.path.join("browser-secret", "t3-browser-secret");
        const candidates = environment.isPackaged
          ? [environment.path.join(environment.resourcesPath, relative)]
          : [
              environment.path.join(
                environment.rootDir,
                "native",
                "browser-secret",
                "build",
                environment.processArch,
                "t3-browser-secret",
              ),
              ...environment.resolveResourcePathCandidates(relative),
            ];
        for (const candidate of candidates) {
          if (yield* fileSystem.exists(candidate).pipe(Effect.orElseSucceed(() => false))) {
            return candidate;
          }
        }
        return undefined;
      }),
    );
  }),
);
