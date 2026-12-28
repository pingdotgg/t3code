import { trustHostKeyPrompt } from "@t3tools/client-runtime/connection";

import { getMessages } from "gt-react";
import { ensureLocalApi } from "~/localApi";

/** Asks before a changed host key is trusted, showing the fingerprint to compare. */
export async function confirmTrustHostKey(
  environment: string,
  offered: { readonly fingerprint: string },
): Promise<boolean> {
  const { title, message } = trustHostKeyPrompt(
    { environment, fingerprint: offered.fingerprint },
    await getMessages(),
  );
  return ensureLocalApi().dialogs.confirm(`${title}\n${message}`);
}
