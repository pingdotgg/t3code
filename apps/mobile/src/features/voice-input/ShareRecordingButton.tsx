import { useGT } from "gt-react-native";
import { useState } from "react";
import { Alert, Pressable } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { shareLocalAttachment } from "../../lib/attachmentDownload";

export function ShareRecordingButton(props: { readonly uri: string }) {
  const gt = useGT();
  const [sharing, setSharing] = useState(false);
  const share = () => {
    setSharing(true);
    void shareLocalAttachment({
      uri: props.uri,
      attachment: { name: `recording-${Date.now()}.m4a`, mimeType: "audio/mp4" },
      signal: new AbortController().signal,
    })
      .catch((error: unknown) =>
        Alert.alert(gt`Could not share file`, error instanceof Error ? error.message : undefined),
      )
      .finally(() => setSharing(false));
  };
  return (
    <Pressable
      accessibilityLabel={gt`Save or share`}
      accessibilityRole="button"
      className="size-[30px] items-center justify-center active:opacity-70"
      disabled={sharing}
      hitSlop={8}
      onPress={share}
    >
      <SymbolView
        name="square.and.arrow.up"
        size={16}
        tintColorClassName="accent-icon"
        type="monochrome"
      />
    </Pressable>
  );
}
