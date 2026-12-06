import {
  modelAnnotationTarget,
  parseModelNotes,
} from "@t3tools/client-runtime/model-preview/annotations";
import type { PreviewAnnotationContextRecord } from "@t3tools/contracts";
import { T, useGT } from "gt-react-native";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";

/**
 * A sent model annotation's notes in its message bubble: numbered lines, then `Open view` and the
 * file name. The link reopens the workspace file at the camera the capture was taken from.
 */
export function SentModelNotes(props: {
  readonly record: PreviewAnnotationContextRecord;
  readonly onOpenView: (href: string) => void;
}) {
  const gt = useGT();
  const target = modelAnnotationTarget(props.record.pageUrl);
  if (!target) return null;
  const notes = parseModelNotes(props.record.comment) ?? [];
  return (
    <View className="gap-1.5 pt-1">
      {notes.map((note) => (
        <Text key={note.number} className="text-base text-user-bubble-foreground">
          <Text className="font-t3-bold text-user-bubble-foreground-muted">{note.number}</Text>
          {`  ${note.text}`}
          {note.stale ? (
            <Text className="text-xs font-t3-medium text-warning-foreground">
              {"  "}
              <T>Stale</T>
            </Text>
          ) : null}
        </Text>
      ))}
      <View className="flex-row items-center gap-1.5">
        {target.path !== null ? (
          <Pressable
            accessibilityRole="link"
            accessibilityLabel={gt`Open view of ${{ name: target.name }}`}
            hitSlop={6}
            className="flex-row items-center gap-1.5"
            onPress={() => props.onOpenView(props.record.pageUrl)}
          >
            <SymbolView name="link" size={14} tintColorClassName="accent-md-link" />
            <Text className="font-t3-medium text-base text-md-link">
              <T>Open view</T>
            </Text>
          </Pressable>
        ) : null}
        <Text
          numberOfLines={1}
          className="min-w-0 shrink text-[13px] text-user-bubble-foreground-muted"
        >
          {target.name}
        </Text>
      </View>
    </View>
  );
}
