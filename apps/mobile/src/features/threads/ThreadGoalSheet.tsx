import type { ProviderGoalPresentation } from "@t3tools/client-runtime/state/thread-execution";
import { useGT } from "gt-react-native";
import { Platform, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListSection } from "../../components/ui/ListSection";
import { Sheet } from "../../components/ui/Sheet";
import { copyTextWithHaptic } from "../../lib/copyTextWithHaptic";

export function ThreadGoalSheet(props: {
  readonly presentation: ProviderGoalPresentation;
  readonly onClose: () => void;
  readonly onResume?: () => void;
  readonly onClear?: () => void;
  readonly actionsDisabled: boolean;
}) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const { presentation } = props;
  return (
    <Sheet title={presentation.title} onClose={props.onClose}>
      <ScrollView
        contentInsetAdjustmentBehavior={Platform.OS === "ios" ? "automatic" : "never"}
        contentContainerStyle={{
          paddingHorizontal: 20,
          paddingTop: 12,
          gap: 20,
          paddingBottom: Math.max(20, insets.bottom),
        }}
      >
        <ListSection title={gt`Goal objective`}>
          <Text selectable textRole="body" className="px-4 py-3 text-foreground">
            {presentation.objective}
          </Text>
        </ListSection>
        {presentation.usage !== null ? (
          <ListSection title={gt`Usage`}>
            <View className="flex-row items-center gap-2.5 px-4 py-3">
              <SymbolView
                name="chart.bar.xaxis"
                size={15}
                tintColorClassName="accent-foreground-muted"
                type="monochrome"
              />
              <Text
                selectable
                textRole="body"
                className="min-w-0 flex-1 text-foreground tabular-nums"
              >
                {presentation.usage}
              </Text>
            </View>
          </ListSection>
        ) : null}
        <ListSection>
          <ListActionRow
            icon="doc.on.doc"
            label={gt`Copy goal`}
            onPress={() => copyTextWithHaptic(presentation.objective)}
          />
          {props.onResume ? (
            <ListActionRow
              icon="play"
              label={gt`Resume goal`}
              disabled={props.actionsDisabled}
              onPress={() => {
                props.onClose();
                props.onResume?.();
              }}
            />
          ) : null}
          {props.onClear ? (
            <ListActionRow
              icon="trash"
              label={gt`Clear goal`}
              tone="danger"
              disabled={props.actionsDisabled}
              onPress={() => {
                props.onClose();
                props.onClear?.();
              }}
            />
          ) : null}
        </ListSection>
      </ScrollView>
    </Sheet>
  );
}
