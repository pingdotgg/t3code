import { msg } from "gt-react";

import { m } from "~/i18n/messages";
import { downloadMedia } from "../media/mediaContent";
import { toastManager } from "../ui/toast";

export function offerRecordingDownload(file: File) {
  toastManager.add({
    type: "error",
    title: m(msg`Couldn't bring ${{ name: file.name }} into this message`),
    timeout: 0,
    actionProps: {
      children: m(msg("Download")),
      onClick: () => void downloadMedia(file, file.name),
    },
  });
}
