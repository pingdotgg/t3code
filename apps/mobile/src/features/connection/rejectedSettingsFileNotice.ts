import {
  createRejectedSettingsFilesAtom,
  rejectedSettingsFileNotice,
  showRejectedSettingsFilesInTurn,
  watchRejectedSettingsFiles,
} from "@t3tools/client-runtime/state/rejected-settings-files";
import { getMessages, msg } from "gt-react-native";

import * as Dialog from "../../components/ui/Dialog";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";

const rejectedSettingsFilesAtom = createRejectedSettingsFilesAtom({
  presentationsAtom: environmentPresentations.presentationsAtom,
  configProjection: serverEnvironment.configProjection,
});

/** Tells the user, once per launch, that a server runs on defaults because of its settings file. */
export function installRejectedSettingsFileNotice(): () => void {
  return watchRejectedSettingsFiles({
    registry: appAtomRegistry,
    filesAtom: rejectedSettingsFilesAtom,
    show: showRejectedSettingsFilesInTurn(async (file) => {
      const m = await getMessages();
      const notice = rejectedSettingsFileNotice(file);
      await new Promise<void>((resolve) => {
        Dialog.alert(
          m(notice.title),
          m(notice.description),
          [{ text: m(msg("OK")), onPress: () => resolve() }],
          { cancelable: false, onDismiss: () => resolve() },
        );
      });
    }),
  });
}
