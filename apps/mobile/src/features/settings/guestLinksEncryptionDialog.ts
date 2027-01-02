import { msg } from "gt-react-native";

import * as Dialog from "../../components/ui/Dialog";
import type { MessageResolver } from "../../i18n/messages";

/**
 * Asks whether guest links stay on when Require encryption is turned on. Android
 * alerts hold three buttons, so the docs link lives behind the Encryption keys row.
 */
export function confirmGuestLinksEncryption(
  onChoice: (choice: "keep-both" | "turn-off-other") => void,
  m: MessageResolver,
): void {
  Dialog.alert(
    m(msg("Guest links aren't end-to-end encrypted")),
    m(
      msg(
        "Guests open their link in a browser, which can't use end-to-end encryption. Their connection is encrypted like any website, and T3 Connect relays it as regular web traffic. Everything else from other networks stays end-to-end encrypted.",
      ),
    ),
    [
      { text: m(msg("Cancel")), style: "cancel" },
      {
        text: m(msg("Turn off guest links")),
        onPress: () => onChoice("turn-off-other"),
      },
      { text: m(msg("Keep both on")), onPress: () => onChoice("keep-both") },
    ],
  );
}
