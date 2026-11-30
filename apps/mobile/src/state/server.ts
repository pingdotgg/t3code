import { createServerEnvironmentAtoms } from "@t3tools/client-runtime/state/server";
import {
  createOutdatedServerDescriptionCommand,
  createOutdatedServerUpdateCommand,
} from "@t3tools/client-runtime/state/outdatedServerUpdate";
import { createEnvironmentServerConfigsAtom } from "@t3tools/client-runtime/state/shell";

import { environmentCatalog } from "../connection/catalog";
import { connectionAtomRuntime } from "../connection/runtime";
import { environmentSession } from "./session";
import { File, Paths } from "expo-file-system";
import * as Dialog from "../components/ui/Dialog";

export const serverEnvironment = createServerEnvironmentAtoms(connectionAtomRuntime, {
  initialConfigValueAtom: environmentSession.initialConfigValueAtom,
  omitRefreshedProviders: true,
  offlineSettings: {
    storage: {
      read: (id) => {
        const file = new File(Paths.document, `settings-updates-${encodeURIComponent(id)}.json`);
        return file.exists ? file.textSync() : null;
      },
      write: (id, value) => {
        const file = new File(Paths.document, `settings-updates-${encodeURIComponent(id)}.json`);
        const staged = new File(Paths.document, `${file.name}.tmp`);
        staged.create({ overwrite: true });
        staged.write(value);
        staged.moveSync(file, { overwrite: true });
      },
    },
    onFailure: () =>
      Dialog.alert("Could not sync queued settings", "Try again when the server is available."),
  },
});
export const describeOutdatedServer = createOutdatedServerDescriptionCommand(connectionAtomRuntime);
export const updateOutdatedServer = createOutdatedServerUpdateCommand(connectionAtomRuntime);
export const environmentServerConfigsAtom = createEnvironmentServerConfigsAtom({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  serverConfigValueAtom: serverEnvironment.configValueAtom,
});
