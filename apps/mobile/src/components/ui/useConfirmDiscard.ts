import { useGT } from "gt-react-native";

import * as Dialog from "./Dialog";

/** Asks before unsaved input is dropped. */
export function useConfirmDiscard() {
  const gt = useGT();
  return (onDiscard: () => void) =>
    Dialog.alert(
      gt`Discard changes?`,
      gt`Your unsaved changes will be lost.`,
      [
        { text: gt`Keep editing`, style: "cancel" },
        { text: gt`Discard changes`, style: "destructive", onPress: onDiscard },
      ],
      { cancelable: true },
    );
}
