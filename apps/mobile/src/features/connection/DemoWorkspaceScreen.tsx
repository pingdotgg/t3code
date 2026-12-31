import { useNavigation } from "@react-navigation/native";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppBar } from "../../components/ui/AppBar";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";

const checkoutDiff = "- return total > 50\n+ return total >= 50";

export function DemoWorkspaceScreen() {
  const navigation = useNavigation();
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const [decision, setDecision] = useState<"approved" | "declined" | null>(null);
  const [sent, setSent] = useState(false);
  const [messages, setMessages] = useState(false);
  const reply =
    decision === "approved"
      ? gt`The fix passed both tests. It’s ready for review.`
      : gt`I’ve paused the change. Let’s review it together.`;
  return (
    <View className="flex-1 bg-sheet">
      <AppBar title={gt`Demo workspace`} onClose={() => navigation.goBack()} />
      <ScreenScrollView
        contentInsetAdjustmentBehavior="automatic"
        className="flex-1"
        contentContainerStyle={{ padding: 20, gap: 16, paddingBottom: insets.bottom + 24 }}
      >
        <Text className="text-sm leading-normal text-foreground-muted">{gt`Offline sample • Closing this workspace resets your changes. Nothing is sent to a computer or teammate.`}</Text>
        <View className="flex-row flex-wrap gap-2">
          <Button
            size="compact"
            tone={messages ? "secondary" : "primary"}
            label={gt`Agent thread`}
            onPress={() => setMessages(false)}
          />
          <Button
            size="compact"
            tone={messages ? "primary" : "secondary"}
            label={gt`Team chat`}
            onPress={() => setMessages(true)}
          />
        </View>
        <Text accessibilityRole="header" className="font-t3-bold text-2xl">
          {messages ? gt`Launch team` : gt`Fix free shipping at $50`}
        </Text>
        {messages ? (
          <>
            <View className="gap-2 rounded-[24px] bg-grouped-card p-5">
              <Text className="font-t3-semibold">{gt`Maya`}</Text>
              <Text>{gt`A $50 order still shows a delivery fee. Is the checkout fix ready?`}</Text>
            </View>
            {sent ? (
              <View className="gap-2 rounded-[24px] bg-grouped-card p-5">
                <Text className="font-t3-semibold">{gt`You`}</Text>
                <Text>{reply}</Text>
              </View>
            ) : decision ? (
              <>
                <Text className="text-foreground-muted">{gt`Suggested reply`}</Text>
                <Text>{reply}</Text>
                <Button tone="primary" label={gt`Send demo reply`} onPress={() => setSent(true)} />
              </>
            ) : (
              <Button label={gt`Review the fix`} onPress={() => setMessages(false)} />
            )}
          </>
        ) : (
          <>
            <View className="gap-3 rounded-[24px] bg-grouped-card p-5">
              <Text className="font-t3-semibold">{gt`Coding agent`}</Text>
              <Text>{gt`Checkout only waives shipping above $50. I can include orders at exactly $50 and test both sides of the cutoff.`}</Text>
              <Text className="text-sm text-foreground-muted">checkout.ts</Text>
              <View className="gap-1 rounded-xl bg-subtle-strong p-3">
                <Text selectable>{checkoutDiff}</Text>
              </View>
              {decision ? (
                <Text accessibilityLiveRegion="polite">
                  {decision === "approved"
                    ? gt`Approved • 2 tests passed. A $49.99 order keeps the fee and a $50 order ships free.`
                    : gt`Declined • No files changed. Tests skipped.`}
                </Text>
              ) : (
                <View className="flex-row flex-wrap gap-2">
                  <Button
                    tone="primary"
                    label={gt`Approve`}
                    onPress={() => setDecision("approved")}
                  />
                  <Button label={gt`Decline`} onPress={() => setDecision("declined")} />
                </View>
              )}
            </View>
            {decision ? (
              <Button
                label={sent ? gt`View reply` : gt`Update the team`}
                onPress={() => setMessages(true)}
              />
            ) : null}
          </>
        )}
        {decision ? (
          <Button
            tone="text"
            label={gt`Reset demo`}
            onPress={() => {
              setDecision(null);
              setSent(false);
              setMessages(false);
            }}
          />
        ) : null}
      </ScreenScrollView>
    </View>
  );
}
