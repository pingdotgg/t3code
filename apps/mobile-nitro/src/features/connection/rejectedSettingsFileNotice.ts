import {
  createRejectedSettingsFilesAtom,
  rejectedSettingsFileNotice,
  showRejectedSettingsFilesInTurn,
  watchRejectedSettingsFiles,
} from "@t3tools/client-runtime/state/rejected-settings-files";

import { m } from "../../i18n/messages.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { showAlert } from "../../ui/uikit.ts";

const rejectedSettingsFilesAtom = createRejectedSettingsFilesAtom({
  presentationsAtom: environmentPresentations.presentationsAtom,
  configProjection: serverEnvironment.configProjection,
});

/** Tells the user, once per launch, that a server runs on defaults because of its settings file. */
export function installRejectedSettingsFileNotice(): () => void {
  return watchRejectedSettingsFiles({
    registry: appAtomRegistry,
    filesAtom: rejectedSettingsFilesAtom,
    show: showRejectedSettingsFilesInTurn((file) => {
      const notice = rejectedSettingsFileNotice(file);
      return showAlert(m(notice.title), m(notice.description));
    }),
  });
}
