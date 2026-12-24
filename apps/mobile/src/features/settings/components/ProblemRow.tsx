import { firstSentence } from "@t3tools/client-runtime/provider-page-text";
import { useGT } from "gt-react-native";

import * as Dialog from "../../../components/ui/Dialog";
import type { AppSymbolName } from "../../../components/ui/AppSymbol";
import { ListRow } from "../../../components/ui/ListRow";

/** Shows all of a message that its row has only one line for, and what can be tried again. */
export function useReasonAlert() {
  const gt = useGT();
  return (title: string, reason: string, retry?: () => void) =>
    Dialog.alert(title, reason, [
      { text: gt`Close`, style: "cancel" },
      ...(retry === undefined ? [] : [{ text: gt`Try again`, onPress: retry }]),
    ]);
}

/** What went wrong in a section, in one line. Tapping it shows the rest. */
export function ProblemRow({
  icon,
  title,
  reason,
  retry,
}: {
  /** For a section whose rows have icons. */
  readonly icon?: AppSymbolName;
  readonly title: string;
  readonly reason: string;
  readonly retry?: () => void;
}) {
  const showReason = useReasonAlert();
  return (
    <ListRow
      {...(icon === undefined ? {} : { icon })}
      label={title}
      tone="danger"
      description={firstSentence(reason)}
      oneLine
      onPress={() => showReason(title, reason, retry)}
    />
  );
}
