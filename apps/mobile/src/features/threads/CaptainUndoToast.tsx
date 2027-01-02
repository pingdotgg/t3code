import { useGT } from "gt-react-native";
import { View } from "react-native";

import { Toast } from "../../components/ui/Toast";
import {
  dismissThreadUndoNotice,
  readThreadUndoNotice,
  useThreadUndoNotice,
  useUndoNoticeInList,
} from "../home/thread-undo-notice";

/** Undoes a thread's move to or from a captain where it was made. Lists have their own notice. */
export function CaptainUndoToast(props: {
  readonly bottom: number;
  /** A thread list can be on screen too. */
  readonly besideList?: boolean;
}) {
  const gt = useGT();
  const notice = useThreadUndoNotice();
  const shownInList = useUndoNoticeInList();
  if (props.besideList && shownInList) return null;
  if (notice?.action !== "MovedToCaptain" && notice?.action !== "RemovedFromCaptain") return null;
  return (
    <View
      pointerEvents="box-none"
      className="absolute right-4 left-4 z-[100]"
      style={{ bottom: props.bottom }}
    >
      <Toast
        // A swipe that is still sliding the last one out must not take this one along.
        key={notice.sequence}
        message={
          notice.action === "MovedToCaptain" ? gt`Moved to captain` : gt`Removed from captain`
        }
        action={{ label: gt`Undo`, onPress: () => void notice.undo() }}
        dismissMode="swipe"
        onDismiss={() => {
          if (readThreadUndoNotice() === notice) dismissThreadUndoNotice();
        }}
      />
    </View>
  );
}
