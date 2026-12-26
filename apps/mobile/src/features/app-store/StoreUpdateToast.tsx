import { useAtomValue } from "@effect/atom-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT } from "gt-react-native";

import { Toast } from "../../components/ui/Toast";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import { openStorePage, storeUpdateAtom } from "./storeUpdate";

/** Offers a newer store release until the user swipes that release away. */
export function StoreUpdateToast(props: {
  readonly onCollapsedHeightChange: (height: number) => void;
}) {
  const gt = useGT();
  const update = useAtomValue(storeUpdateAtom);
  const preferences = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  if (
    update === null ||
    !AsyncResult.isSuccess(preferences) ||
    preferences.value.dismissedStoreUpdate === update
  ) {
    return null;
  }
  return (
    <Toast
      key={update}
      message={gt`Update available`}
      icon="arrow.down.circle"
      singleLine
      action={{ label: gt`Update`, onPress: openStorePage }}
      dismissMode="swipe"
      onDismiss={() => void savePreferences({ dismissedStoreUpdate: update })}
      onCollapsedHeightChange={props.onCollapsedHeightChange}
    />
  );
}
