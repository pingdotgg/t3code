import type { ThreadReferenceCopyTarget } from "@t3tools/client-runtime/thread-reference";

import { hideToast, showToast } from "../../ui/uikit.ts";

export function showCopiedToast(target: ThreadReferenceCopyTarget): void {
  showToast({
    message: target.successTitle,
    actionTitle: "",
    onAction: () => {},
    onDismiss: () => {},
  });
  setTimeout(() => hideToast(), 2_500);
}
