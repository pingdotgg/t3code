// oxlint-disable effecttsgo/node-builtin-import -- Runs at module load, before the Effect runtime exists.
// Side-effect module: `main.ts` imports it first. See CueStartupEnvironment.ts.
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as Electron from "electron";

import { applyCueStartupEnvironment } from "./CueStartupEnvironment.ts";

applyCueStartupEnvironment({
  env: process.env,
  appVersion: Electron.app.getVersion(),
  homeDirectory: NodeOS.homedir(),
  joinPath: NodePath.join,
});
