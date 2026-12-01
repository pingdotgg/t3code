import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  DEFAULT_SERVER_SETTINGS,
  type LabServantSettings as LabServantSettingsValue,
  type ServerSettings,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as ServerSettingsModule from "../serverSettings.ts";
import * as LabServant from "./LabServant.ts";
import * as LabServantCommitTests from "./LabServantCommitTests.ts";
import * as LabServantCore from "./LabServantCore.ts";
import * as LabServantDevStacks from "./LabServantDevStacks.ts";
import * as LabServantEnvironments from "./LabServantEnvironments.ts";
import type * as LabServantExec from "./LabServantExec.ts";
import * as LabServantGit from "./LabServantGit.ts";
import * as LabServantGitActions from "./LabServantGitActions.ts";
import * as LabServantHealth from "./LabServantHealth.ts";
import * as LabServantHost from "./LabServantHost.ts";
import * as LabServantImport from "./LabServantImport.ts";
import * as LabServantInventory from "./LabServantInventory.ts";
import * as LabServantJobs from "./LabServantJobs.ts";
import * as LabServantLogs from "./LabServantLogs.ts";
import * as LabServantMaintenance from "./LabServantMaintenance.ts";
import * as LabServantMonitor from "./LabServantMonitor.ts";
import * as LabServantMysql from "./LabServantMysql.ts";
import * as LabServantObservations from "./LabServantObservations.ts";
import * as LabServantSettings from "./LabServantSettings.ts";
import * as LabServantSource from "./LabServantSource.ts";
import * as LabServantStore from "./LabServantStore.ts";
import * as LabServantSync from "./LabServantSync.ts";

/** Changes the server settings a LabServant test layer reads. */
export class TestSettings extends Context.Service<
  TestSettings,
  { readonly set: (patch: Partial<LabServantSettingsValue>) => Effect.Effect<void> }
>()("t3/labservant/LabServant.testkit/TestSettings") {}

/** Server settings with only what LabServant reads; `TestSettings.set` publishes a change. */
const layerTestSettings = (initial: Partial<LabServantSettingsValue> = {}) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const current = yield* Ref.make<ServerSettings>({
        ...DEFAULT_SERVER_SETTINGS,
        labservant: { ...DEFAULT_SERVER_SETTINGS.labservant, ...initial },
      });
      const changes = yield* PubSub.unbounded<ServerSettings>();
      return Layer.merge(
        Layer.mock(ServerSettingsModule.ServerSettingsService)({
          getSettings: Ref.get(current),
          streamChanges: Stream.fromPubSub(changes),
          subscribeChanges: PubSub.subscribe(changes).pipe(Effect.map(Stream.fromSubscription)),
        }),
        Layer.succeed(TestSettings, {
          set: (patch) =>
            Ref.updateAndGet(current, (settings) => ({
              ...settings,
              labservant: { ...settings.labservant, ...patch },
            })).pipe(Effect.flatMap((settings) => PubSub.publish(changes, settings))),
        }),
      );
    }),
  );

/** A source checkout (with `.git` and `.env`) and an environments folder in a temp folder. */
export const makeCheckouts = Effect.fn("test.makeCheckouts")(function* (
  sourceEnv = "DB_HOST=127.0.0.1\nDB_PORT=3306\nDB_USERNAME=root\nDB_PASSWORD=hunter22-secret\n",
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const base = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-labservant-" });
  const home = path.join(base, "t3");
  // Where ServerConfig.layerTest puts the state folder for this home.
  const stateDir = path.join(home, "userdata");
  const root = path.join(base, "environments");
  const sourcePath = path.join(root, "labservant");
  yield* fileSystem.makeDirectory(path.join(sourcePath, ".git"), { recursive: true });
  yield* fileSystem.makeDirectory(stateDir, { recursive: true });
  yield* fileSystem.writeFileString(path.join(sourcePath, ".env"), sourceEnv);
  return { base, home, stateDir, root, sourcePath };
});

export interface TestLayerOptions {
  /** A T3 home; the state folder is `<home>/userdata`. */
  readonly home: string;
  readonly exec: Layer.Layer<LabServantExec.LabServantExec>;
  readonly settings?: Partial<LabServantSettingsValue>;
  readonly lsManagerDataDirs?: ReadonlyArray<string>;
  readonly environments?: Layer.Layer<LabServantEnvironments.LabServantEnvironments>;
  readonly commitTests?: Layer.Layer<LabServantCommitTests.LabServantCommitTests>;
  readonly devStacks?: Layer.Layer<LabServantDevStacks.LabServantDevStacks>;
}

const platform = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);

/** Store, jobs and their dependencies over a fake exec, as the job and store tests need. */
export const layerRuntime = (options: Omit<TestLayerOptions, "settings">) =>
  LabServantCore.layer.pipe(
    Layer.provideMerge(LabServantJobs.layer),
    Layer.provideMerge(
      Layer.mergeAll(
        LabServantStore.layerWith({ lsManagerDataDirs: options.lsManagerDataDirs ?? [] }),
        LabServantObservations.layer,
        LabServantMysql.layer,
      ),
    ),
    Layer.provideMerge(options.exec),
    Layer.provideMerge(ServerConfig.layerTest("/", options.home)),
    Layer.provideMerge(platform),
  );

/** The whole feature as LabServantLayer composes it, over a fake exec and test settings. */
export const layerTest = (options: TestLayerOptions) => {
  const runtime = layerRuntime(options).pipe(
    Layer.provideMerge(LabServantSettings.layer),
    Layer.provideMerge(layerTestSettings(options.settings)),
  );
  const leafFeatures = Layer.mergeAll(
    LabServantGit.layer,
    LabServantInventory.layer,
    LabServantLogs.layer,
    LabServantHost.layer,
    options.devStacks ?? LabServantDevStacks.layer,
  );
  const features = Layer.mergeAll(
    LabServantGitActions.layer,
    options.commitTests ?? LabServantCommitTests.layer,
    LabServantImport.layer,
  ).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        options.environments ?? LabServantEnvironments.layer,
        LabServantMaintenance.layer,
        LabServantHealth.layer,
        LabServantSource.layer,
      ),
    ),
    Layer.provideMerge(LabServantSync.layer),
    Layer.provideMerge(leafFeatures),
    Layer.provideMerge(runtime),
  );
  return LabServant.layer.pipe(
    Layer.provideMerge(LabServantMonitor.layer),
    Layer.provideMerge(features),
  );
};
