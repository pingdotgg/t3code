import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  createTextGeneratorModelAtoms,
  type TextGeneratorCommands,
} from "@t3tools/client-runtime/text-generators";

import { appAtomRegistry } from "../../state/atom-registry";
import { serverEnvironment } from "../../state/server";

// A failure's cause can hold the key, so it's shown and not logged.
const SILENT = { reportFailure: false, reportDefect: false };

export const textGeneratorModels = createTextGeneratorModelAtoms(
  serverEnvironment.listTextGeneratorModels,
);

export const textGeneratorCommands: TextGeneratorCommands = {
  settings: (environmentId) =>
    appAtomRegistry.get(serverEnvironment.settingsValueAtom(environmentId)),
  update: (environmentId, patch) =>
    runAtomCommand(
      appAtomRegistry,
      serverEnvironment.updateSettings,
      { environmentId, input: { patch } },
      SILENT,
    ),
  listModels: (target) =>
    runAtomCommand(appAtomRegistry, serverEnvironment.listTextGeneratorModels, target, SILENT),
  rereadModels: (environmentId, id) =>
    textGeneratorModels.reread(appAtomRegistry, environmentId, id),
};
