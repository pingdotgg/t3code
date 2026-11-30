import { KIN_WORK_COPY } from "@t3tools/client-runtime/kin/kinWorkChanges";
import { useEffect } from "react";
import { View } from "react-native";

import { Toast } from "../../../components/ui/Toast";

const UNDO_MS = 8_000;

/**
 * A change with a way back, such as Mark done or a new due date: its Undo, for eight seconds.
 * Over the dock at `bottom`, or in place above a screen's footer when `bottom` is null.
 */
export function KinTasksUndoToast(props: {
  readonly text: string;
  readonly bottom: number | null;
  readonly onUndo: (() => void) | null;
  readonly onDismiss: () => void;
}) {
  const { onDismiss, onUndo } = props;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the Undo stays eight seconds, then the change only lives in the task's Activity
  useEffect(() => {
    const timer = setTimeout(onDismiss, UNDO_MS);
    return () => clearTimeout(timer);
  }, [onDismiss]);
  const toast = (
    <Toast
      // Without an Undo beside it, a notice wraps so its whole sentence is read.
      singleLine={onUndo !== null}
      opaque
      message={props.text}
      {...(onUndo === null ? {} : { action: { label: KIN_WORK_COPY.undo, onPress: onUndo } })}
      dismissMode="swipe"
      onDismiss={onDismiss}
    />
  );
  if (props.bottom === null) return <View className="px-4 pb-2">{toast}</View>;
  return (
    <View
      collapsable={false}
      className="absolute right-4 left-4 z-[100]"
      style={{ bottom: props.bottom }}
      pointerEvents="box-none"
    >
      {toast}
    </View>
  );
}
