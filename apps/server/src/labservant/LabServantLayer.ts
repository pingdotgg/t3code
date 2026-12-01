import * as Layer from "effect/Layer";

import * as LabServant from "./LabServant.ts";
import * as LabServantCommitTests from "./LabServantCommitTests.ts";
import * as LabServantCore from "./LabServantCore.ts";
import * as LabServantDevStacks from "./LabServantDevStacks.ts";
import * as LabServantEnvironments from "./LabServantEnvironments.ts";
import * as LabServantExec from "./LabServantExec.ts";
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
import * as LabServantMcp from "./mcp/LabServantMcp.ts";

// Each tier sees every tier below it. A feature that needs another feature goes a tier above it.
const infrastructure = Layer.mergeAll(
  LabServantStore.layer,
  LabServantObservations.layer,
  LabServantMysql.layer,
  LabServantSettings.layer,
).pipe(Layer.provideMerge(LabServantExec.layer));

const runtime = LabServantCore.layer.pipe(
  Layer.provideMerge(LabServantJobs.layer),
  Layer.provideMerge(infrastructure),
);

const leafFeatures = Layer.mergeAll(
  LabServantGit.layer,
  LabServantInventory.layer,
  LabServantLogs.layer,
  LabServantHost.layer,
  LabServantDevStacks.layer,
);

const features = Layer.mergeAll(
  LabServantGitActions.layer,
  LabServantCommitTests.layer,
  LabServantImport.layer,
).pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      LabServantEnvironments.layer,
      LabServantMaintenance.layer,
      LabServantHealth.layer,
      LabServantSource.layer,
    ),
  ),
  Layer.provideMerge(LabServantSync.layer),
  Layer.provideMerge(leafFeatures),
  Layer.provideMerge(runtime),
);

/** LabServant, provided once in server.ts. Cheap to build: nothing runs until it is turned on. */
export const layer = Layer.merge(LabServant.layer, LabServantMcp.layer).pipe(
  Layer.provideMerge(LabServantMonitor.layer),
  Layer.provideMerge(features),
);
