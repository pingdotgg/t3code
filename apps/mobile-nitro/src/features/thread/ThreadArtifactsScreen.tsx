import { useAtomValue } from "@effect/atom-react";
import { isAtomCommandInterrupted, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  selectThreadArtifacts,
  sortThreadArtifacts,
  threadArtifactHref,
} from "@t3tools/client-runtime/thread-artifacts";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { msg } from "gt-i18n";
import { useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { openUrl } from "../../platform/native.ts";
import type { DetailRoutes } from "../../routes.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { useEnvironmentScope } from "../../state/server.ts";
import { environmentThreadDetails, threadEnvironment } from "../../state/threads.ts";
import { Icon } from "../../ui/Icon.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { RelativeTimeText } from "../../ui/RelativeTimeText.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { copyText, showAlert } from "../../ui/uikit.ts";

export function ThreadArtifactsScreen() {
  const theme = useTheme();
  const m = useMessages();
  const ref = useRoute().params as DetailRoutes["ThreadArtifacts"];
  const { environmentId, threadId } = ref;
  const artifacts =
    useAtomValue(environmentThreadDetails.structureValueAtom(ref, selectThreadArtifacts)) ?? [];
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar title={{ text: m(msg("Artifacts")) }} />
      <ScrollPage paddingHorizontal={16} paddingTop={8} paddingBottom={24}>
        {artifacts.length === 0 ? (
          <Text fontSize={14} color={theme.muted} textAlign="center" layout={{ paddingTop: 24 }}>
            {m(msg("No artifacts in this thread yet."))}
          </Text>
        ) : null}
        {sortThreadArtifacts(artifacts).map(({ artifactId, title, url, updatedAt }) => {
          const href = threadArtifactHref(url);
          return (
            <View key={artifactId} layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <Pressable
                disabled={!href}
                onPress={() => {
                  if (href) openUrl(href);
                }}
                layout={{
                  flex: 1,
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 12,
                  paddingTop: 14,
                  paddingBottom: 14,
                }}
              >
                <Icon name="doc.text" size={18} color={theme.iconMuted} />
                <Text fontSize={16} color={theme.foreground} numberOfLines={2} layout={{ flex: 1 }}>
                  {title}
                </Text>
                <RelativeTimeText timestamp={updatedAt} fontSize={12} color={theme.muted} />
              </Pressable>
              <View
                layout={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}
              >
                <Icon name="ellipsis" size={18} color={theme.iconMuted} />
                <MenuOverlay
                  accessibilityTitle={m(msg`Actions for ${{ title }}`)}
                  items={[
                    {
                      id: "copy",
                      title: m(msg("Copy link")),
                      systemImage: "link",
                      disabled: false,
                      group: "",
                      on: false,
                    },
                    ...(canOperate
                      ? [
                          {
                            id: "remove",
                            title: m(msg("Remove from list")),
                            systemImage: "trash",
                            destructive: true,
                            disabled: false,
                            group: "",
                            on: false,
                          },
                        ]
                      : []),
                  ]}
                  onSelect={async (id) => {
                    if (id === "copy") copyText(url);
                    if (id === "remove" && canOperate) {
                      const result = await runAtomCommand(
                        appAtomRegistry,
                        threadEnvironment.removeArtifact,
                        { environmentId, input: { threadId, artifactId } },
                      );
                      if (result._tag === "Failure" && !isAtomCommandInterrupted(result))
                        void showAlert(
                          m(msg("Could not remove the artifact")),
                          m(msg("Try again.")),
                        );
                    }
                  }}
                />
              </View>
            </View>
          );
        })}
      </ScrollPage>
    </View>
  );
}
