import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import {
  isLinkedThreadWorking,
  type LinkedThreadFailure,
  type LinkedThreadTarget,
  linkedThreadFailure,
} from "@t3tools/client-runtime/linked-thread";
import {
  buildThreadFeed,
  createThreadFeedCache,
  type ThreadFeedEntry,
} from "@t3tools/client-runtime/work-log/thread-feed";
import { resolveUserMessagePresentation } from "@t3tools/client-runtime/user-message";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2WorkflowOrigin } from "@t3tools/contracts/orchestrationV2";
import { markdownWithCodexArtifactTemplateNames } from "@t3tools/shared/codexArtifactTemplatesMarkdown";
import * as Cause from "effect/Cause";
import { msg } from "gt-i18n";
import { useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useLocale, useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { peerLinkEnvironment } from "../../state/peerLinks.ts";
import { Button } from "../../ui/Button.tsx";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { GlassSurface } from "../../ui/GlassSurface.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { Markdown } from "../markdown/Markdown.tsx";
import { useFloatingBottom } from "../../ui/bottomInsets.ts";
import { useSafeArea } from "../../ui/safeArea.ts";

/** A workflow's message: names the workflow, and opens its run where this app is connected to it. */
function LinkedWorkflowMessage(props: {
  readonly text: string;
  readonly run: OrchestrationV2WorkflowOrigin;
  readonly onOpenRun: (run: OrchestrationV2WorkflowOrigin) => void;
}) {
  const { run } = props;
  const theme = useTheme();
  const m = useMessages();
  const connected = useAtomValue(
    environmentPresentations.connectionPhaseAtom(run.environmentId),
    (phase) => phase === "connected",
  );
  return (
    <View layout={{ alignSelf: "flex-end", alignItems: "flex-end", marginLeft: 40, gap: 4 }}>
      <View
        layout={{ gap: 4, paddingLeft: 14, paddingRight: 14, paddingTop: 10, paddingBottom: 10 }}
        style={{ background: theme.userBubble, cornerRadius: 18 }}
      >
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <Icon
            name="point.3.connected.trianglepath.dotted"
            size={14}
            color={theme.userBubbleForegroundMuted}
          />
          <Text
            fontSize={14}
            fontWeight="medium"
            color={theme.userBubbleForegroundMuted}
            numberOfLines={1}
            iosRenderer="label"
            layout={{ flexShrink: 1 }}
          >
            {run.workflow}
          </Text>
        </View>
        <Text fontSize={14} color={theme.userBubbleForeground} numberOfLines={0}>
          {props.text}
        </Text>
      </View>
      {connected ? (
        <Pressable
          onPress={() => props.onOpenRun(run)}
          layout={{ minHeight: 28, justifyContent: "center" }}
        >
          <Text fontSize={12} fontWeight="medium" color={theme.secondary}>
            {m(msg("Open run"))}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}

/** One feed entry, reading rows only: what needs the thread's environment is left out. */
function LinkedThreadEntry(props: {
  readonly entry: ThreadFeedEntry;
  readonly onOpenRun: (run: OrchestrationV2WorkflowOrigin) => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { entry } = props;
  if (entry.type === "activity-group") {
    return (
      <View layout={{ gap: 6 }}>
        {entry.activities.map((activity) => (
          <Text
            key={activity.id}
            fontSize={12}
            color={activity.status === "failure" ? theme.danger : theme.muted}
            numberOfLines={1}
            iosRenderer="label"
          >
            {activity.summary}
          </Text>
        ))}
      </View>
    );
  }
  if (entry.type === "sent-message") {
    return <Markdown text={markdownWithCodexArtifactTemplateNames(entry.text, m)} />;
  }
  if (entry.type !== "message" || entry.message.text.trim() === "") return null;
  const { text, workflowRun } = resolveUserMessagePresentation(entry.message);
  if (entry.message.role === "user" && workflowRun) {
    return <LinkedWorkflowMessage text={text} run={workflowRun} onOpenRun={props.onOpenRun} />;
  }
  return entry.message.role === "user" ? (
    <View
      layout={{
        alignSelf: "flex-end",
        marginLeft: 40,
        paddingLeft: 14,
        paddingRight: 14,
        paddingTop: 10,
        paddingBottom: 10,
      }}
      style={{ background: theme.userBubble, cornerRadius: 18 }}
    >
      <Text fontSize={14} color={theme.userBubbleForeground} numberOfLines={0}>
        {entry.message.text}
      </Text>
    </View>
  ) : (
    <Markdown text={markdownWithCodexArtifactTemplateNames(entry.message.text, m)} />
  );
}

function FailureCard(props: {
  readonly failure: LinkedThreadFailure;
  readonly stale: boolean;
  readonly onRetry: () => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  return (
    <View
      layout={{ gap: 4, padding: 14, borderWidth: 1 }}
      style={{
        background: theme.dangerBackground,
        borderColor: theme.dangerBorder,
        cornerRadius: 16,
      }}
    >
      <Text fontSize={14} fontWeight="medium" color={theme.danger}>
        {props.failure.title}
      </Text>
      <Text fontSize={14} color={theme.danger} numberOfLines={0}>
        {props.stale
          ? `${props.failure.detail} ${m(msg("Showing what was read before."))}`
          : props.failure.detail}
      </Text>
      {props.failure.retryable ? (
        <View layout={{ marginTop: 8 }}>
          <Button label={m(msg("Try again"))} compact onPress={props.onRetry} />
        </View>
      ) : null}
    </View>
  );
}

export type LinkedThreadInspectorProps = DetailRoutes["LinkedThread"] & {
  readonly onMaximize: () => void;
  readonly onBackToAgents?: () => void;
};

/**
 * apps/mobile's LinkedThreadSheet: a linked environment's thread, read through the environment
 * this app is connected to. The app never connects to the linked one, so the view only reads.
 */
export function LinkedThreadScreen(props?: { readonly inspector?: LinkedThreadInspectorProps }) {
  const locale = useLocale();
  const theme = useTheme();
  const m = useMessages();
  const insets = useSafeArea("left", "right");
  const footerBottom = useFloatingBottom(6, 10);
  const routeParams = useRoute().params as DetailRoutes["LinkedThread"];
  const inspector = props?.inspector;
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const openRun = (run: OrchestrationV2WorkflowOrigin) => {
    // Closing first lands on the run when the thread was opened from it.
    if (inspector === undefined) navigation.goBack();
    navigation.navigate("WorkflowRun", {
      environmentId: run.environmentId,
      runId: run.runId,
      title: run.workflow,
    });
  };
  const params = inspector ?? routeParams;
  const [target] = useState<LinkedThreadTarget>(() => ({
    viaEnvironmentId: EnvironmentId.make(params.viaEnvironmentId),
    environmentId: EnvironmentId.make(params.environmentId),
    threadId: ThreadId.make(params.threadId),
    label: params.label,
    title: params.title ?? null,
  }));
  const [viewTarget] = useState(() => ({
    environmentId: target.viaEnvironmentId,
    input: { environmentId: target.environmentId, threadId: target.threadId },
  }));
  const via =
    useAtomValue(
      environmentPresentations.presentationAtom(target.viaEnvironmentId),
      (presentation) => presentation?.entry.target.label,
    ) ?? m(msg("this environment"));
  // The stream runs while this screen is mounted; what it last showed stays for a return visit.
  const live = useAtomValue(peerLinkEnvironment.threadView(viewTarget));
  const retry = useAtomRefresh(peerLinkEnvironment.threadView(viewTarget));
  const view = useAtomValue(peerLinkEnvironment.lastThreadView(viewTarget));
  const error = (live._tag === "Failure" ? Cause.squash(live.cause) : null) ?? view?.error ?? null;
  const failure =
    error === null ? null : linkedThreadFailure(error, { via, label: target.label }, m);
  const projection = view?.thread.projection ?? null;
  const [feedCache] = useState(createThreadFeedCache);
  const feed =
    projection === null
      ? []
      : buildThreadFeed(projection.visibleTurnItems, {
          attempts: projection.attempts,
          nodes: projection.nodes,
          cache: feedCache,
          resolve: m,
          locale,
        });
  const working = projection !== null && isLinkedThreadWorking(projection);
  const showHistoryError =
    view !== null && view.thread.historyCursor !== null && view.history.failed;

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      {inspector === undefined ? null : (
        <NavigationBar
          title={{
            text: params.title ?? m(msg`Thread on ${{ label: params.label }}`),
            subtitle: params.label,
          }}
          actions={{
            items: [
              ...(inspector.onBackToAgents === undefined
                ? []
                : [
                    {
                      id: "back-to-agents",
                      title: m(msg("Agents")),
                      systemImage: "chevron.left",
                    },
                  ]),
              {
                id: "maximize",
                title: m(msg("Expand")),
                systemImage: "arrow.up.left.and.arrow.down.right",
              },
            ],
            onSelect: (id) => {
              if (id === "back-to-agents") inspector.onBackToAgents?.();
              else inspector.onMaximize();
            },
          }}
        />
      )}
      <ScrollPage gap={12} paddingTop={12} paddingBottom={12} paddingHorizontal={20}>
        {view === null || projection === null ? (
          failure === null ? (
            <View
              key="reading"
              layout={{ flexDirection: "row", alignItems: "center", gap: 8, paddingTop: 24 }}
            >
              <ActivityIndicator />
              <Text fontSize={14} color={theme.muted}>
                {m(msg`Reading from ${{ label: target.label }}…`)}
              </Text>
            </View>
          ) : (
            <FailureCard key="failure" failure={failure} stale={false} onRetry={retry} />
          )
        ) : (
          <>
            {view.thread.historyCursor !== null ? (
              <View key="earlier" layout={{ alignItems: "center", gap: 4 }}>
                <View>
                  <Button
                    label={view.history.loading ? m(msg("Loading…")) : m(msg("Load earlier"))}
                    tone="text"
                    compact
                    disabled={view.history.loading}
                    onPress={view.loadEarlier}
                  />
                </View>
                {showHistoryError ? (
                  <Text fontSize={12} color={theme.danger} textAlign="center">
                    {m(msg("Could not load earlier turns. Try again."))}
                  </Text>
                ) : null}
              </View>
            ) : null}
            {feed.length === 0 ? (
              <Text key="empty" fontSize={14} color={theme.muted}>
                {m(msg("Nothing in this thread yet."))}
              </Text>
            ) : null}
            {feed.map((entry) => (
              <LinkedThreadEntry key={entry.id} entry={entry} onOpenRun={openRun} />
            ))}
            {failure === null ? null : (
              <FailureCard key="failure" failure={failure} stale onRetry={retry} />
            )}
          </>
        )}
      </ScrollPage>
      <GlassSurface
        cornerRadius={22}
        layout={{
          marginLeft: insets.left + 12,
          marginRight: insets.right + 12,
          marginBottom: footerBottom,
          paddingLeft: 16,
          paddingRight: 16,
          paddingTop: 12,
          paddingBottom: 12,
          gap: 2,
        }}
      >
        <Text fontSize={14} fontWeight="bold" color={theme.foreground}>
          {m(msg("Read-only"))}
        </Text>
        <Text fontSize={12} color={theme.secondary} numberOfLines={1} iosRenderer="label">
          {working
            ? m(msg`On ${{ label: target.label }} via ${{ via }} · Working`)
            : m(msg`On ${{ label: target.label }} via ${{ via }}`)}
        </Text>
      </GlassSurface>
    </View>
  );
}
