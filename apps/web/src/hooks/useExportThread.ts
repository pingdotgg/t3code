import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef, ThreadExportFormat } from "@t3tools/contracts";
import { msg, useMessages } from "gt-react";

import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { orchestrationEnvironment } from "../state/orchestration";
import { useAtomCommand } from "../state/use-atom-command";

function downloadThreadExportFile(filename: string, mimeType: string, content: string): void {
  // Blob downloads keep desktop's custom app scheme from navigating to an external browser.
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.style.display = "none";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 30_000);
}

export function useExportThread() {
  const m = useMessages();
  const fetchExport = useAtomCommand(orchestrationEnvironment.threadExport, {
    reportFailure: false,
  });

  return async (threadRef: ScopedThreadRef, format: ThreadExportFormat) => {
    const result = await fetchExport({
      environmentId: threadRef.environmentId,
      input: {
        threadId: threadRef.threadId,
        format,
      },
    });
    if (result._tag === "Success") {
      downloadThreadExportFile(result.value.filename, result.value.mimeType, result.value.content);
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: m(msg("Failed to export thread")),
          description:
            thrownErrorMessage(squashAtomCommandFailure(result), m) ?? m(msg("An error occurred.")),
        }),
      );
    }
  };
}
