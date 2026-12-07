import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { resolveFilesystemReadAccess } from "@t3tools/client-runtime/state/filesystem";
import {
  AuthOrchestrationReadScope,
  AuthTerminalOperateScope,
  AuthTerminalReadScope,
  EnvironmentId,
  ThreadId,
} from "@t3tools/contracts";
import { part, plural, useGT, useLocale, useMessages } from "gt-react-native";
import { View } from "react-native";

import { AppBar } from "../../components/ui/AppBar";
import { ListRow } from "../../components/ui/ListRow";
import { ListSection } from "../../components/ui/ListSection";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { useThreadDevicePreviewCount } from "../../state/device";
import { useThreadServerBrowserTabCount } from "../../state/preview";
import { useEnvironmentPresentation } from "../../state/presentation";
import { useEnvironmentQuery } from "../../state/query";
import { environmentSession, useEnvironmentScope } from "../../state/session";
import { useThreadSelection } from "../../state/use-thread-selection";
import { useSelectedThreadWorktree } from "../../state/use-selected-thread-worktree";
import { vcsEnvironment } from "../../state/vcs";
import { useOpenThreadInspector } from "./thread-inspector-navigation";
import { PullRequestGlyph } from "../pull-requests/pullRequestGlyphs";

export function ThreadWorkspaceRouteScreen({
  route,
}: StaticScreenProps<{ readonly environmentId: string; readonly threadId: string }>) {
  const navigation = useNavigation();
  const gt = useGT();
  const numberFormat = new Intl.NumberFormat(useLocale());
  const messages = useMessages();
  const environmentId = EnvironmentId.make(route.params.environmentId);
  const threadId = ThreadId.make(route.params.threadId);
  const target = { environmentId, threadId };
  const {
    selectedThread,
    selectedThreadProject,
    selectedEnvironmentRuntime,
    selectedEnvironmentConnection,
  } = useThreadSelection();
  const { selectedThreadCwd } = useSelectedThreadWorktree();
  const environment = useEnvironmentPresentation(environmentId);
  const session = useEnvironmentQuery(environmentSession.sessionStateAtom(environmentId));
  const canReadFiles = resolveFilesystemReadAccess(
    {
      isCatalogReady: environment.isReady,
      connection: environment.presentation?.connection ?? null,
      session: session.data,
      sessionError: session.error,
    },
    messages,
  ).canReadFiles;
  const canReadGit = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const canReadTerminal = useEnvironmentScope(environmentId, AuthTerminalReadScope);
  const canOperateTerminal = useEnvironmentScope(environmentId, AuthTerminalOperateScope);
  const gitStatus = useEnvironmentQuery(
    canReadGit && selectedThread !== null && selectedThreadCwd !== null
      ? vcsEnvironment.status({ environmentId, input: { cwd: selectedThreadCwd } })
      : null,
  );
  const openInspector = useOpenThreadInspector();
  const connected = selectedEnvironmentRuntime?.connectionState === "connected";
  const browserEnabled =
    selectedEnvironmentRuntime?.serverConfig?.environment.capabilities.serverBrowser === true;
  const browserTabCount = useThreadServerBrowserTabCount({
    environmentId,
    threadId,
    enabled: browserEnabled,
  });
  const devicePreviewCount = useThreadDevicePreviewCount({
    environmentId,
    threadId,
    enabled: selectedEnvironmentRuntime?.serverConfig?.settings.enableDeviceSupport === true,
  });
  const subtitle = [
    selectedThreadProject?.title,
    selectedEnvironmentConnection?.environmentLabel,
    selectedThread?.branch,
  ]
    .filter(Boolean)
    .join(" · ");
  const hasWorkspace = selectedThread !== null && selectedThreadCwd !== null;
  const tracksRepositories = (selectedThreadProject?.trackedFolders?.length ?? 0) > 0;
  const hasRepositories = gitStatus.data?.isRepo === true || tracksRepositories;
  const canOpenWorkspace = connected && hasWorkspace && canReadFiles;
  const changedFiles =
    canOpenWorkspace && !tracksRepositories && !gitStatus.isPending && gitStatus.error === null
      ? (gitStatus.data?.workingTree.files.length ?? 0)
      : 0;
  const openDevice = () => {
    if (!openInspector(target, { type: "device", ...target }))
      navigation.navigate("ThreadDevicePreview", target);
  };

  return (
    <View className="flex-1 bg-screen">
      <AppBar
        title={gt`Workspace`}
        subtitle={subtitle}
        onBack={() => navigation.goBack()}
        hideBottomBorder
      />
      <ScreenContent surface="screen">
        <NativeScrollView
          contentInsetAdjustmentBehavior="automatic"
          contentContainerClassName="gap-4 px-4 py-4"
        >
          <ListSection>
            <ListRow
              label={gt({ context: "screen title, workspace files" })`Files`}
              icon="folder"
              disabled={!canOpenWorkspace}
              onPress={() => navigation.navigate("ThreadFiles", target)}
            />
            <ListRow
              label={gt`Terminal`}
              icon="terminal"
              disabled={
                !connected ||
                !selectedThreadProject?.workspaceRoot ||
                !(canReadTerminal || canOperateTerminal)
              }
              onPress={() => navigation.navigate("ThreadTerminal", target)}
            />
            <ListRow
              label={gt`Review changes`}
              icon="text.bubble"
              detail={
                changedFiles > 0
                  ? gt`${plural(
                      { count: changedFiles },
                      {
                        one: part`${{ count: numberFormat.format(changedFiles) }} file changed`,
                        other: part`${{ count: numberFormat.format(changedFiles) }} files changed`,
                      },
                    )}`
                  : undefined
              }
              disabled={!canOpenWorkspace || !hasRepositories}
              onPress={() => navigation.navigate("ThreadReview", target)}
            />
            <ListRow
              label={gt`Source control`}
              icon="point.topleft.down.curvedto.point.bottomright.up"
              disabled={!connected || !hasWorkspace || !canReadGit}
              onPress={() => navigation.navigate("GitOverview", target)}
            />
            <ListRow
              label={gt`Browser`}
              icon="globe"
              detail={
                connected && browserEnabled && browserTabCount > 0
                  ? numberFormat.format(browserTabCount)
                  : undefined
              }
              disabled={!connected || !browserEnabled || browserTabCount === 0}
              onPress={() => navigation.navigate("ThreadBrowserPreview", target)}
            />
            <ListRow
              label={gt`Device previews`}
              icon="iphone"
              detail={
                connected && devicePreviewCount > 0
                  ? numberFormat.format(devicePreviewCount)
                  : undefined
              }
              disabled={!connected || devicePreviewCount === 0}
              onPress={openDevice}
            />
            <ListRow
              label={gt`Pull requests`}
              icon={PullRequestGlyph.pullRequest}
              disabled={!selectedThread}
              onPress={() => navigation.navigate("ThreadPullRequests", target)}
            />
            <ListRow
              label={gt`Agents`}
              icon="person.2"
              disabled={!selectedThread}
              onPress={() => navigation.navigate("ThreadAgents", target)}
            />
            <ListRow
              label={gt`Background work`}
              icon="clock"
              disabled={!selectedThread}
              onPress={() => navigation.navigate("ThreadBackgroundWork", target)}
            />
          </ListSection>
        </NativeScrollView>
      </ScreenContent>
    </View>
  );
}
