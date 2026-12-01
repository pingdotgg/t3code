import {
  LABSERVANT_SOURCE_TARGET,
  type LabServantBrowser,
  type LabServantError,
  type LabServantHostApp,
  LabServantRefusal,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as LabServantCore from "./LabServantCore.ts";
import * as LabServantExec from "./LabServantExec.ts";
import * as LabServantSettings from "./LabServantSettings.ts";

/** Opens Finder, TablePlus or a browser on the server's Mac; `unavailable-on-machine` elsewhere. */
export class LabServantHost extends Context.Service<
  LabServantHost,
  {
    readonly open: (target: string, app: LabServantHostApp) => Effect.Effect<void, LabServantError>;
    /** Opens a URL LabServant made itself in the preferred browser. */
    readonly browse: (url: string) => Effect.Effect<void, LabServantError>;
  }
>()("t3/labservant/LabServantHost") {}

const OPEN_TIMEOUT = "20 seconds";

const BROWSER_APPS: Record<Exclude<LabServantBrowser, "default">, string> = {
  chrome: "Google Chrome",
  safari: "Safari",
  firefox: "Firefox",
  arc: "Arc",
  edge: "Microsoft Edge",
  brave: "Brave Browser",
};

/** TablePlus opens a connection from a URL; the name and colour tell checkouts apart. */
function tablePlusUrl(input: {
  readonly user: string;
  readonly password: string;
  readonly host: string;
  readonly port: string;
  readonly database: string;
  readonly name: string;
}): string {
  const credentials = `${encodeURIComponent(input.user)}:${encodeURIComponent(input.password)}`;
  return `mysql://${credentials}@${input.host}:${input.port}/${encodeURIComponent(input.database)}?statusColor=2F96B4&env=local&name=${encodeURIComponent(input.name)}`;
}

const make = Effect.gen(function* () {
  const core = yield* LabServantCore.LabServantCore;
  const exec = yield* LabServantExec.LabServantExec;
  const settings = yield* LabServantSettings.LabServantSettings;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;

  const open = Effect.fn("LabServantHost.open")(function* (target: string, app: LabServantHostApp) {
    yield* Effect.annotateCurrentSpan("labservant.host_app", app);
    const capabilities = yield* settings.capabilities;
    if (app === "finder" ? !capabilities.finder : !capabilities.tablePlus)
      return yield* new LabServantRefusal({ reason: "unavailable-on-machine" });
    // Any owned checkout, ready or not: a failed environment is exactly when you look inside.
    const env = target === LABSERVANT_SOURCE_TARGET ? undefined : yield* core.environment(target);
    const path = env === undefined ? (yield* core.context).sourcePath : yield* core.ownedPath(env);
    if (app === "finder") {
      yield* exec.run(["open", path], { cwd: path, timeout: OPEN_TIMEOUT });
      return;
    }
    const { sourceEnv } = yield* core.context;
    const url = tablePlusUrl({
      user: sourceEnv.DB_USERNAME || "root",
      password: sourceEnv.DB_PASSWORD || "",
      host: sourceEnv.DB_HOST || "127.0.0.1",
      port: sourceEnv.DB_PORT || "3306",
      database: env === undefined ? (sourceEnv.DB_DATABASE ?? "") : env.database,
      name: env?.name ?? "labservant",
    });
    yield* exec.run(["open", "-a", "TablePlus", url], { cwd: path, timeout: OPEN_TIMEOUT });
  });

  const browse = Effect.fn("LabServantHost.browse")(function* (url: string) {
    const capabilities = yield* settings.capabilities;
    if (!capabilities.finder)
      return yield* new LabServantRefusal({ reason: "unavailable-on-machine" });
    const resolved = yield* settings.current;
    const browser = resolved.enabled ? resolved.prefs.browser : "default";
    yield* Effect.annotateCurrentSpan("labservant.browser", browser);
    if (browser === "default") {
      yield* exec.run(["open", url], { cwd: "/", timeout: OPEN_TIMEOUT });
      return;
    }
    const app = BROWSER_APPS[browser];
    const bundle = `${app}.app`;
    const appPath = yield* Effect.findFirst(
      [
        path.join("/Applications", bundle),
        path.join(home, "Applications", bundle),
        path.join("/System/Applications", bundle),
      ],
      (candidate) => fileSystem.exists(candidate).pipe(Effect.orElseSucceed(() => false)),
    );
    if (appPath._tag === "None")
      return yield* new LabServantRefusal({
        reason: "unavailable-on-machine",
        detail: `${app} isn't installed on this Mac. Choose another browser in LabServant preferences.`,
      });
    yield* exec.run(["open", "-a", appPath.value, url], {
      cwd: "/",
      timeout: OPEN_TIMEOUT,
    });
  });

  return LabServantHost.of({ open, browse });
});

export const layer = Layer.effect(LabServantHost, make);
