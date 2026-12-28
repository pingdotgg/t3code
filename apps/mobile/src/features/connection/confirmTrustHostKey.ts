import { trustHostKeyPrompt } from "@t3tools/client-runtime/connection";
import { msg } from "gt-react-native";

import * as Dialog from "../../components/ui/Dialog";
import type { MessageResolver } from "../../i18n/messages";

/** Asks before a changed host key is trusted, showing the fingerprint to compare. */
export function confirmTrustHostKey(
  environment: string,
  offered: { readonly fingerprint: string },
  onTrust: () => void,
  m: MessageResolver,
): void {
  const prompt = trustHostKeyPrompt({ environment, fingerprint: offered.fingerprint }, m);
  Dialog.alert(prompt.title, prompt.message, [
    { text: m(msg("Cancel")), style: "cancel" },
    { text: prompt.confirm, onPress: onTrust },
  ]);
}
