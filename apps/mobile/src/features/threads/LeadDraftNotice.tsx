import { useGT } from "gt-react-native";
import { View } from "react-native";

import { Notice } from "../../components/ui/Notice";
import { updateComposerDraftSettings } from "../../state/use-composer-drafts";

/** Shown while a new task will start as a lead; dismissing it starts an ordinary thread. */
export function LeadDraftNotice(props: { readonly draftKey: string }) {
  const gt = useGT();
  return (
    <View className="px-4 pb-3">
      <Notice
        message={gt`This thread starts as a lead. It runs other threads for you and messages you when it matters.`}
        icon="square.stack.3d.up"
        floating
        onDismiss={() => updateComposerDraftSettings(props.draftKey, { lead: undefined })}
        dismissLabel={gt`Start an ordinary thread`}
      />
    </View>
  );
}
