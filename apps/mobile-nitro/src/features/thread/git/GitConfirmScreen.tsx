import {
  changeRequestTerminologyFor,
  resolveDefaultBranchActionDialogCopy,
} from "@t3tools/client-runtime/state/vcs";
import { msg } from "gt-i18n";
import { useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../../i18n/messages.ts";
import type { DetailRoutes } from "../../../routes.ts";
import { Button } from "../../../ui/Button.tsx";
import { NavigationBar } from "../../../ui/NavigationBar.tsx";
import { ScrollPage } from "../../../ui/ScrollPage.tsx";
import { useTheme } from "../../../ui/theme.ts";
import { continueDefaultBranchAction, useThreadGit } from "./threadGit.ts";

/** apps/mobile's GitConfirmSheet: run the action on the default branch, or on a feature branch. */
export function GitConfirmScreen() {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const params = useRoute().params as DetailRoutes["GitConfirm"];
  const [threadRef] = useState(() => ({
    environmentId: params.environmentId,
    threadId: params.threadId,
  }));
  const git = useThreadGit(threadRef);
  const { status, target } = git;
  const action = params.confirmAction;
  // The route only names the action; what the sheet says about it comes from the checkout.
  const branchName = status?.refName ?? null;
  const copy =
    branchName === null
      ? null
      : resolveDefaultBranchActionDialogCopy(
          {
            action,
            branchName,
            includesCommit: action === "commit_push" || action === "commit_push_pr",
            terminology: changeRequestTerminologyFor(status),
          },
          m,
        );

  const [isRunning, setIsRunning] = useState(false);
  const run = (featureBranch: boolean) => {
    if (target === null || copy === null || branchName === null) return;
    setIsRunning(true);
    void continueDefaultBranchAction(
      navigation,
      { target, status, canWrite: git.canWrite, canChangeBranch: git.canChangeBranch },
      action,
      featureBranch,
      branchName,
    ).finally(() => setIsRunning(false));
  };

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar title={{ text: m(msg("Confirm action")) }} />
      <ScrollPage gap={20} paddingTop={16} paddingBottom={24} paddingHorizontal={20}>
        <View
          key="intro"
          layout={{ alignItems: "center", gap: 4, paddingTop: 8, paddingBottom: 4 }}
        >
          <Text fontSize={12} fontWeight="bold" color={theme.muted}>
            {m(msg({ context: "eyebrow label above a confirmation title" })`Confirm`).toUpperCase()}
          </Text>
          <Text
            fontSize={30}
            fontWeight="bold"
            color={theme.foreground}
            textAlign="center"
            numberOfLines={0}
          >
            {copy?.title ?? m(msg("Run action on default branch?"))}
          </Text>
          <Text
            fontSize={14}
            fontWeight="medium"
            color={theme.secondary}
            textAlign="center"
            numberOfLines={0}
          >
            {copy?.description ?? m(msg("Choose how to continue."))}
          </Text>
        </View>
        <View key="actions" layout={{ gap: 12 }}>
          <Button
            icon="arrow.right.circle"
            label={copy?.continueLabel ?? m(msg("Continue"))}
            fullWidth
            disabled={!git.canWrite || copy === null || target === null || isRunning}
            onPress={() => run(false)}
          />
          <Button
            icon="arrow.branch"
            label={m(msg("Feature branch & continue"))}
            tone="primary"
            fullWidth
            disabled={!git.canChangeBranch || copy === null || target === null || isRunning}
            onPress={() => run(true)}
          />
        </View>
      </ScrollPage>
    </View>
  );
}
