import { type StaticScreenProps, useNavigation } from "@react-navigation/native";
import {
  selectThreadArtifacts,
  sortThreadArtifacts,
  threadArtifactHref,
} from "@t3tools/client-runtime/thread-artifacts";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg, useGT, useMessages } from "gt-react-native";
import { Alert, Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { RelativeTime } from "../../components/RelativeTime";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Menu } from "../../components/ui/Menu";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { copyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { tryOpenWebLink } from "../../lib/openExternalUrl";
import { useEnvironmentScope } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useThreadStructureValue } from "../../state/use-thread-detail";

export function ThreadArtifactsSheet({ route }: StaticScreenProps<ScopedThreadRef>) {
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const gt = useGT();
  const m = useMessages();
  const { environmentId, threadId } = route.params;
  const artifacts = useThreadStructureValue(route.params, selectThreadArtifacts) ?? [];
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const remove = useAtomCommand(threadEnvironment.removeArtifact, { reportFailure: false });
  return (
    <View collapsable={false} className="flex-1 bg-sheet">
      <SheetHeader title={m(msg("Artifacts"))} onClose={() => navigation.goBack()} />
      <ScreenContent>
        <ScrollView
          nestedScrollEnabled
          className="flex-1"
          contentInsetAdjustmentBehavior="automatic"
          contentContainerClassName="px-4 pt-2"
          contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 16) + 8 }}
        >
          {artifacts.length === 0 ? (
            <Text className="pt-6 text-center text-sm text-foreground-muted">
              {m(msg("No artifacts in this thread yet."))}
            </Text>
          ) : null}
          {sortThreadArtifacts(artifacts).map(({ artifactId, title, url, updatedAt }) => {
            const href = threadArtifactHref(url);
            return (
              <View key={artifactId} className="flex-row items-center gap-2">
                <Pressable
                  accessibilityRole="link"
                  disabled={!href}
                  className="min-w-0 flex-1 flex-row items-center gap-3 py-3 active:opacity-60"
                  onPress={async () => {
                    if (href && !(await tryOpenWebLink(href))) Alert.alert(gt`Could not open link`);
                  }}
                >
                  <SymbolView
                    name="doc.text"
                    size={18}
                    tintColorClassName="accent-foreground-muted"
                    type="monochrome"
                  />
                  <Text numberOfLines={2} className="min-w-0 flex-1 text-foreground">
                    {title}
                  </Text>
                  <Text className="text-xs text-foreground-muted">
                    <RelativeTime timestamp={updatedAt} />
                  </Text>
                </Pressable>
                <Menu
                  accessibilityLabel={gt`Actions for ${{ title }}`}
                  accessibilityRole="button"
                  accessible
                  title={title}
                  actions={[
                    { id: "copy", title: gt`Copy link`, image: "link" },
                    ...(canOperate
                      ? [
                          {
                            id: "remove",
                            title: m(msg("Remove from list")),
                            image: "trash",
                            attributes: { destructive: true },
                          },
                        ]
                      : []),
                  ]}
                  onPressAction={async ({ nativeEvent }) => {
                    if (nativeEvent.event === "copy") void copyTextWithHaptic(url);
                    if (nativeEvent.event === "remove" && canOperate) {
                      const result = await remove({
                        environmentId,
                        input: { threadId, artifactId },
                      });
                      if (result._tag === "Failure")
                        Alert.alert(m(msg("Could not remove the artifact")));
                    }
                  }}
                >
                  <View className="size-11 items-center justify-center">
                    <SymbolView
                      name="ellipsis"
                      size={18}
                      tintColorClassName="accent-foreground-muted"
                      type="monochrome"
                    />
                  </View>
                </Menu>
              </View>
            );
          })}
        </ScrollView>
      </ScreenContent>
    </View>
  );
}
