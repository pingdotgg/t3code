import { downloadDetails, trackDownload } from "@t3tools/client-runtime/download-progress";
import type { FileDownload } from "./downloadResponse";
import { type M, msg } from "gt-react";
import { toastManager } from "../ui/toast";

export async function withDownloadToast(
  m: M,
  title: string,
  save: (download: FileDownload) => Promise<void>,
) {
  const controller = new AbortController();
  let id: string | undefined;
  const meter = trackDownload(controller.signal, (progress) => {
    const { amount, speed, percent } = downloadDetails(progress, m);
    const description = [amount, speed, percent].filter(Boolean).join(" · ");
    if (id !== undefined) toastManager.update(id, { description });
    else
      id = toastManager.add({
        type: "loading",
        title,
        description,
        timeout: 0,
        actionProps: { children: m(msg("Cancel")), onClick: () => controller.abort() },
      });
  });
  try {
    await save({ signal: controller.signal, update: meter.update });
  } catch (cause) {
    if (!controller.signal.aborted) throw cause;
  } finally {
    meter.stop();
    if (id !== undefined) toastManager.close(id);
  }
}
