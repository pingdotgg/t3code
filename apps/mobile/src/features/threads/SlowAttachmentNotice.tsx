import { useAtomValue } from "@effect/atom-react";
import { useGT } from "gt-react-native";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import {
  keepWaitingForAttachments,
  slowAttachmentLoadsAtom,
  stopWaitingForAttachments,
} from "../../state/slowAttachmentLoads";

/** Shown in the composer of the draft whose attachment is still loading, and nowhere else. */
export function SlowAttachmentNotice(props: { readonly draftKey: string }) {
  const gt = useGT();
  const slow = useAtomValue(slowAttachmentLoadsAtom, (loads) => loads[props.draftKey] === true);
  if (!slow) return null;
  return (
    <View accessibilityRole="alert" className="gap-0.5 px-4 pt-1.5">
      <Text accessibilityLiveRegion="polite" className="text-xs font-t3-medium text-foreground">
        {gt`Still loading an attachment`}
      </Text>
      <Text className="text-xs text-foreground-muted">
        {gt`It may still be downloading from cloud storage. Keep waiting, or stop waiting to carry on without it.`}
      </Text>
      <View className="flex-row justify-end">
        <Button
          size="compact"
          tone="text"
          label={gt`Keep waiting`}
          onPress={() => keepWaitingForAttachments(props.draftKey)}
        />
        <Button
          size="compact"
          tone="text"
          label={gt`Stop waiting`}
          onPress={() => stopWaitingForAttachments(props.draftKey)}
        />
      </View>
    </View>
  );
}
