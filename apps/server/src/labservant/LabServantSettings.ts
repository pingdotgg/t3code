// @effect-diagnostics nodeBuiltinImport:off - `~` in a configured path expands to the home folder.
import * as NodeOS from "node:os";

import type {
  LabServantCapabilities,
  LabServantSettings as LabServantSettingsValue,
  ServerSettings,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as HostProcess from "@t3tools/shared/HostProcess";

import * as ServerSettingsModule from "../serverSettings.ts";
import { toolPath } from "./LabServantExec.ts";

export type ResolvedLabServant =
  | { readonly enabled: false }
  | {
      readonly enabled: true;
      /** Absolute, or empty when not set. */
      readonly sourcePath: string;
      /** Absolute, or empty when not set. */
      readonly root: string;
      readonly prefs: LabServantSettingsValue;
    };

const expandHome = (value: string, home: string) =>
  value === "~" ? home : value.startsWith("~/") ? `${home}${value.slice(1)}` : value;

/** Settings → what LabServant runs with. Relative paths stay unset; only absolute ones count. */
function resolveLabServant(
  settings: LabServantSettingsValue,
  path: Pick<Path.Path, "isAbsolute" | "resolve">,
  home = NodeOS.homedir(),
): ResolvedLabServant {
  if (!settings.enabled) return { enabled: false };
  const absolute = (value: string) => {
    const expanded = expandHome(value, home);
    return expanded !== "" && path.isAbsolute(expanded) ? path.resolve(expanded) : "";
  };
  return {
    enabled: true,
    sourcePath: absolute(settings.sourcePath),
    root: absolute(settings.environmentsRoot),
    prefs: settings,
  };
}

const sameResolved = (a: ResolvedLabServant, b: ResolvedLabServant) =>
  JSON.stringify(a) === JSON.stringify(b);

export const samePaths = (a: ResolvedLabServant, b: ResolvedLabServant) =>
  a.enabled && b.enabled
    ? a.sourcePath === b.sourcePath && a.root === b.root
    : a.enabled === b.enabled;

export class LabServantSettings extends Context.Service<
  LabServantSettings,
  {
    readonly current: Effect.Effect<ResolvedLabServant>;
    /** The current value first, then each distinct change. */
    readonly changes: Stream.Stream<ResolvedLabServant>;
    /** What this machine has: Herd, TablePlus, a MySQL client, the fastest copy. */
    readonly capabilities: Effect.Effect<LabServantCapabilities>;
  }
>()("t3/labservant/LabServantSettings") {}

const make = Effect.gen(function* () {
  const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const resolve = (settings: ServerSettings) => resolveLabServant(settings.labservant, path);
  const current = serverSettings.getSettings.pipe(
    Effect.map(resolve),
    // Unreadable settings leave LabServant off rather than guessing.
    Effect.orElseSucceed((): ResolvedLabServant => ({ enabled: false })),
  );

  const onPath = (name: string) =>
    Effect.forEach(toolPath().split(":"), (dir) =>
      fileSystem.exists(path.join(dir, name)).pipe(Effect.orElseSucceed(() => false)),
    ).pipe(Effect.map((found) => found.some(Boolean)));

  const capabilities = Effect.gen(function* () {
    const platform = yield* HostProcess.Platform;
    const darwin = platform === "darwin";
    return {
      platform,
      herd: darwin && (yield* onPath("herd")),
      tablePlus:
        darwin &&
        (yield* fileSystem
          .exists("/Applications/TablePlus.app")
          .pipe(Effect.orElseSucceed(() => false))),
      finder: darwin,
      mysqlClient: yield* onPath("mysql"),
      clone: darwin ? "clonefile" : platform === "linux" ? "reflink" : "copy",
    } satisfies LabServantCapabilities;
  }).pipe(Effect.withSpan("LabServantSettings.capabilities"));

  const changes = Stream.unwrap(
    Effect.gen(function* () {
      // Subscribe before reading so a change between the two is not lost.
      const later = yield* serverSettings.subscribeChanges;
      const first = yield* current;
      return Stream.concat(Stream.make(first), later.pipe(Stream.map(resolve)));
    }),
  ).pipe(Stream.changesWith(sameResolved));

  return LabServantSettings.of({ current, changes, capabilities });
});

export const layer = Layer.effect(LabServantSettings, make);
