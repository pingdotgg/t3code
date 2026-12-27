// Adapted from Paolo Auletta (https://github.com/paolo-auletta/better-t3), MIT.
import {
  mobileRegionOverlay,
  readMobileRegion,
} from "@t3tools/client-runtime/mobile-region-selection";
import { regionCommentRecord } from "@t3tools/client-runtime/region-comment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
import { useGT } from "gt-react-native";
import { View } from "react-native";
import { WebView } from "react-native-webview";

import * as Dialog from "../../components/ui/Dialog";
import { useBarOverlap } from "../../components/ui/useBarInset";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { uuidv4 } from "../../lib/uuid";
import { insertComposerDraftContext } from "../../state/use-composer-drafts";

export function RegionComment(props: {
  threadRef: ScopedThreadRef;
  path: string;
  onClose: () => void;
  onAttached: () => void;
}) {
  const gt = useGT();
  const top = useBarOverlap();
  const select = (data: string) => {
    const selection = readMobileRegion(data);
    if (!selection) return;
    void Dialog.prompt({
      title: gt`Region comment`,
      placeholder: gt`Add an optional comment...`,
      initialValue: "",
      confirmText: gt`Add to composer`,
      onConfirm: (comment) => {
        const record = regionCommentRecord({
          id: uuidv4(),
          path: props.path,
          comment,
          selection,
          createdAt: new Date().toISOString(),
        });
        const key = scopedThreadKey(props.threadRef.environmentId, props.threadRef.threadId);
        if (
          !insertComposerDraftContext(key, {
            text: formatComposerContextReference(record),
            context: { version: 1, records: [record] },
          })
        ) {
          Dialog.alert(
            gt`Too many context items`,
            gt`Remove some context from the draft and try again.`,
          );
          return;
        }
        props.onAttached();
        props.onClose();
      },
      onCancel: props.onClose,
    });
  };
  return (
    <View className="absolute inset-x-0 bottom-0" style={{ top }}>
      <WebView
        source={{ html: mobileRegionOverlay(gt`Drag to select`) }}
        originWhitelist={["*"]}
        scrollEnabled={false}
        style={{ backgroundColor: "transparent" }}
        onMessage={(event) => select(event.nativeEvent.data)}
      />
    </View>
  );
}
