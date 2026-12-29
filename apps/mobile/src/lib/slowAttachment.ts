import {
  SLOW_ATTACHMENT_STOP_MESSAGE,
  SLOW_ATTACHMENT_TITLE,
} from "@t3tools/client-runtime/state/attachments";
import { getMessages, msg } from "gt-react-native";

import * as Dialog from "../components/ui/Dialog";

export async function askToStopWaitingForAttachment(): Promise<boolean> {
  const m = await getMessages();
  return new Promise((resolve) =>
    Dialog.alert(
      m(SLOW_ATTACHMENT_TITLE),
      m(SLOW_ATTACHMENT_STOP_MESSAGE),
      [
        { text: m(msg("Keep waiting")), style: "cancel", onPress: () => resolve(false) },
        { text: m(msg("Stop waiting")), onPress: () => resolve(true) },
      ],
      { cancelable: false },
    ),
  );
}
