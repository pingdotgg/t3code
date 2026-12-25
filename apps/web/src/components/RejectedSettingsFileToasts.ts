import {
  createRejectedSettingsFilesAtom,
  rejectedSettingsFileNotice,
  watchRejectedSettingsFiles,
} from "@t3tools/client-runtime/state/rejected-settings-files";

import type { MessageResolver } from "../i18n/messages";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentPresentations } from "../state/presentation";
import { serverEnvironment } from "../state/server";
import { stackedThreadToast, toastManager } from "./ui/toast";

const rejectedSettingsFilesAtom = createRejectedSettingsFilesAtom({
  presentationsAtom: environmentPresentations.presentationsAtom,
  configProjection: serverEnvironment.configProjection,
});

/** Warns, until dismissed or fixed, that a server runs on defaults because of its settings file. */
export function startRejectedSettingsFileToasts(m: MessageResolver): () => void {
  return watchRejectedSettingsFiles({
    registry: appAtomRegistry,
    filesAtom: rejectedSettingsFilesAtom,
    show: (file) => {
      const notice = rejectedSettingsFileNotice(file);
      const id = toastManager.add(
        stackedThreadToast({
          type: "warning",
          title: m(notice.title),
          description: m(notice.description),
          timeout: 0,
        }),
      );
      return () => toastManager.close(id);
    },
  });
}
