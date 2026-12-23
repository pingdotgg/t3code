import { secretRequestPrivacyNote } from "@t3tools/client-runtime/secret-request";
import type { PastedSecretParts } from "@t3tools/shared/pastedSecretReferences";
import { useMessages } from "gt-react-native";

import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";

const LOCK_SYMBOL: AppSymbolName = { ios: "lock", android: "lock" };

/**
 * An answer's text for the inside of a `Text`, each saved key drawn as a lock link in the app's
 * link color (a sent message's chip takes its color from the native renderer's theme).
 * `explains` makes a key open the note a sent message's key opens.
 */
export function AnswerSecretText(props: { parts: PastedSecretParts; explains?: boolean }) {
  const messages = useMessages();
  return props.parts.map((part, index) =>
    typeof part === "string" ? (
      part
    ) : (
      <Text
        // oxlint-disable-next-line react/no-array-index-key -- parts of one stored answer never reorder
        key={index}
        className="font-t3-medium text-primary-text"
        {...(props.explains
          ? {
              accessibilityRole: "link" as const,
              onPress: () =>
                Dialog.alert(part.name, secretRequestPrivacyNote({ delivery: "file" }, messages)),
            }
          : {})}
      >
        <SymbolView name={LOCK_SYMBOL} size={12} tintColorClassName="accent-primary-text" />{" "}
        {part.name}
      </Text>
    ),
  );
}
