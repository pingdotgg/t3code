import { msg } from "gt-i18n";
import { useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";

import { useMessages } from "../../../i18n/messages.ts";
import type { DetailRoutes } from "../../../routes.ts";
import { GroupedSection } from "../../../ui/Grouped.tsx";
import { NavigationBar } from "../../../ui/NavigationBar.tsx";
import { ScrollPage } from "../../../ui/ScrollPage.tsx";
import { useTheme } from "../../../ui/theme.ts";
import { ChoiceRow } from "../../settings/controls.tsx";
import {
  returnToThread,
  runThreadGitAction,
  setThreadPushRemote,
  useThreadGit,
} from "./threadGit.ts";

/** apps/mobile's GitRemoteSheet: where the branch pushes, or where a waiting push should go. */
export function GitRemoteScreen() {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const params = useRoute().params as DetailRoutes["GitRemote"];
  const [threadRef] = useState(() => ({
    environmentId: params.environmentId,
    threadId: params.threadId,
  }));
  const git = useThreadGit(threadRef);
  const { status, target } = git;
  const { request } = params;

  const select = async (remoteName: string) => {
    if (target === null) return;
    if (request !== undefined) {
      returnToThread(navigation, threadRef);
      await runThreadGitAction(target, { ...request, pushRemote: remoteName }, navigation);
      return;
    }
    if (!status?.refName) return;
    const result = await setThreadPushRemote(target, status.refName, remoteName);
    if (result !== null && navigation.isFocused()) navigation.goBack();
  };

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar
        title={{
          text: request === undefined ? m(msg("Push remote")) : m(msg("Push to which remote?")),
        }}
      />
      <ScrollPage gap={24} paddingTop={16} paddingBottom={24} paddingHorizontal={16}>
        <GroupedSection
          {...(request === undefined
            ? {}
            : {
                footer: m(
                  msg(
                    "This repository has several remotes and the branch has none chosen yet. It will track the one you pick.",
                  ),
                ),
              })}
        >
          {(status?.remotes ?? []).map((remoteName) => (
            <ChoiceRow
              key={remoteName}
              title={remoteName}
              selected={remoteName === status?.pushRemote}
              disabled={!git.canWrite || git.operationLabel !== null || target === null}
              onPress={() => void select(remoteName)}
            />
          ))}
        </GroupedSection>
      </ScrollPage>
    </View>
  );
}
