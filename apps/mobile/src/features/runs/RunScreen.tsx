import { useAtomValue } from "@effect/atom-react";
import {
  DEFAULT_RUN_RECIPIENT,
  runTitle,
  runsAvailability,
  type RunsAvailability,
} from "@t3tools/client-runtime/runs/presentation";
import type {
  EnvironmentId,
  PluginLiveState,
  PluginRun,
  PluginRunMessage,
  PluginRunRole,
  ThreadId,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { useGT } from "gt-react-native";
import { createContext, useState, type ReactElement } from "react";
import { Platform, View } from "react-native";
import { KeyboardStickyView } from "react-native-keyboard-controller";

import { useComposerBottomInset } from "../../components/ComposerSurface";
import { AppBar } from "../../components/ui/AppBar";
import type { AppBarMenuItem } from "../../components/ui/AppBar.types";
import { Button } from "../../components/ui/Button";
import { ErrorBanner } from "../../components/ui/ErrorBanner";
import { Notice } from "../../components/ui/Notice";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { ANDROID_READING_MAX_WIDTH, CHAT_CONTENT_MAX_WIDTH } from "../../lib/layout";
import { deriveBottomControlInsets, type NativeLayoutMetrics } from "../../lib/reserved-regions";
import { uuidv4 } from "../../lib/uuid";
import { NativeLayoutObserver } from "../../native/NativeLayoutObserver";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { useNativeWorkspaceColumnsSupported } from "../../native/NativeWorkspaceColumns";
import { useNativeColumnLayoutMetrics } from "../../native/native-layout-metrics";
import { useAtomCommand } from "../../state/use-atom-command";
import { useSavedRemoteConnection } from "../../state/use-remote-environment-registry";
import { useAdaptiveWorkspaceLayout } from "../layout/AdaptiveWorkspaceLayout";
import {
  useAndroidWorkspaceBack,
  useWorkspaceBackNavigation,
} from "../layout/workspace/useAndroidWorkspaceNavigation";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import { ThreadScreenFallback } from "../threads/ThreadScreenHost";
import { RunAttentionList } from "./RunAttentionList";
import { RunComposer } from "./RunComposer";
import { applyReply, type RunComposerBlock } from "./runComposer.logic";
import { RunFeed } from "./RunFeed";
import { runStatusLineView } from "./runPage.logic";
import {
  mapSendFailure,
  nextRequestId,
  type RunActionFailure,
  type RunSendNotice,
} from "./runScreen.logic";
import { runsEnvironment } from "./runsState";
import { RunStatusLine } from "./RunStatusLine";
import { useRunViewContext } from "./useEnvironmentRuns";

/** Present while the routed thread belongs to a run, so its transcript can lead back to the run. */
export const RunRouteContext = createContext<{
  readonly run: PluginRun;
  readonly openRun: () => void;
} | null>(null);

type RunNotice =
  | { readonly action: "send"; readonly notice: RunSendNotice }
  | { readonly action: "retry" | "cancel"; readonly failure: RunActionFailure };

function useRunActionFailureSentence(failure: RunActionFailure): string {
  const gt = useGT();
  switch (failure) {
    case "interrupted":
      return gt("The connection dropped before the server answered.");
    case "no-permission":
      return gt("You can't send messages on this environment.");
    case "run-closed":
      return gt("This run has closed.");
    case "run-not-found":
      return gt("This run could not be found.");
    case "refused":
      return gt("The server refused the message.");
    case "steering-unavailable":
      return gt("Messaging isn't available on this environment.");
    case "dispatch":
      return gt("Dispatch could not take the message.");
    case "unknown":
      return gt("The server didn't confirm it.");
  }
}

function RunNoticeBanner(props: {
  readonly notice: RunNotice;
  readonly disabled: boolean;
  readonly onSendAgain: () => void;
}) {
  const gt = useGT();
  const { notice } = props;
  const reason = useRunActionFailureSentence(
    notice.action === "send" ? notice.notice.failure : notice.failure,
  );
  const unconfirmed = notice.action === "send" && notice.notice.outcome === "unconfirmed";
  const message =
    notice.action === "send"
      ? unconfirmed
        ? gt("Your message wasn't confirmed and may not have arrived. {reason}", { reason })
        : gt("Your message wasn't sent. {reason}", { reason })
      : notice.action === "retry"
        ? gt("Couldn't send that message again. {reason}", { reason })
        : gt("Couldn't cancel that message. {reason}", { reason });
  return (
    <View className="gap-2">
      <ErrorBanner message={message} />
      {unconfirmed ? (
        <View className="flex-row justify-end">
          <Button
            label={gt("Send again")}
            size="compact"
            disabled={props.disabled}
            onPress={props.onSendAgain}
          />
        </View>
      ) : null}
    </View>
  );
}

function useAvailabilityMessage(availability: RunsAvailability, env: string): string | null {
  const gt = useGT();
  if (availability.kind !== "unavailable") return null;
  switch (availability.reason) {
    case "dp-missing":
      return gt("Dispatch isn't installed on {env}, so this run can't be messaged.", { env });
    case "dp-incompatible":
      return gt("Dispatch on {env} is too old to message this run.", { env });
    case "dp-failed":
      return gt("Dispatch failed on {env}, so this run can't be messaged.", { env });
    case "claude-signed-out":
      return gt("Claude is signed out on {env}, so this run can't be messaged.", { env });
  }
}

export function RunScreen(props: {
  readonly environmentId: EnvironmentId;
  readonly routeThreadId: ThreadId;
  readonly run: PluginRun;
  readonly live: PluginLiveState;
  readonly onShowThread: () => void;
}): ReactElement {
  useAndroidWorkspaceBack();
  const gt = useGT();
  const { environmentId, run, live } = props;
  const goBack = useWorkspaceBackNavigation();
  const selectDetail = useSelectWorkspaceDetail();
  const { layout } = useAdaptiveWorkspaceLayout();
  const composerBottomInset = useComposerBottomInset();
  const usesNativeWorkspaceColumns = useNativeWorkspaceColumnsSupported();
  const [screenMetrics, setScreenMetrics] = useState<NativeLayoutMetrics | null>(null);
  const columnMetrics = useNativeColumnLayoutMetrics();
  const controlInsets = deriveBottomControlInsets(
    usesNativeWorkspaceColumns ? columnMetrics : screenMetrics,
  );
  const [composerHeight, setComposerHeight] = useState(0);

  const environmentLabel =
    useSavedRemoteConnection(environmentId)?.environmentLabel ?? gt("Environment");
  const viewContext = useRunViewContext(environmentId, live);
  const statusLine = runStatusLineView(run, live, viewContext);
  const { status } = statusLine;
  const availability = runsAvailability(live, viewContext.claudeProvider);
  const availabilityMessage = useAvailabilityMessage(availability, environmentLabel);
  const canSendMessages = useAtomValue(
    runsEnvironment.sendRunMessage.permissionAtom(environmentId),
  );
  const sendRunMessage = useAtomCommand(runsEnvironment.sendRunMessage, { reportFailure: false });
  const retryRunMessage = useAtomCommand(runsEnvironment.retryRunMessage, {
    reportFailure: false,
  });
  const cancelRunMessage = useAtomCommand(runsEnvironment.cancelRunMessage, {
    reportFailure: false,
  });

  const [role, setRole] = useState<PluginRunRole>("driver");
  const [text, setText] = useState("");
  const [to, setTo] = useState<PluginRunRole>(DEFAULT_RUN_RECIPIENT);
  const [clientRequestId, setClientRequestId] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [notice, setNotice] = useState<RunNotice | null>(null);

  const block: RunComposerBlock | null =
    status.kind === "offline" || status.kind === "reconnecting"
      ? "offline"
      : run.state === "closed"
        ? "run-closed"
        : !canSendMessages
          ? "no-permission"
          : availability.kind !== "ready" || !availability.steering
            ? "steering-unavailable"
            : null;
  const rateLimitedUntil = status.kind === "rate-limited" ? status.resumesAt : null;

  const send = async () => {
    if (sending || block !== null) return;
    const requestId = nextRequestId(clientRequestId, "send", uuidv4);
    setClientRequestId(requestId);
    setSending(true);
    setNotice(null);
    const result = await sendRunMessage({
      environmentId,
      input: { slug: run.slug, to, text, clientRequestId: requestId },
    });
    setSending(false);
    if (AsyncResult.isSuccess(result)) {
      setText("");
      setTo(DEFAULT_RUN_RECIPIENT);
      setClientRequestId(nextRequestId(requestId, "confirmed"));
      return;
    }
    setNotice({ action: "send", notice: mapSendFailure(result) });
  };
  const retry = async (message: PluginRunMessage) => {
    setNotice(null);
    const result = await retryRunMessage({
      environmentId,
      input: { slug: run.slug, messageId: message.id },
    });
    if (!AsyncResult.isSuccess(result)) {
      setNotice({ action: "retry", failure: mapSendFailure(result).failure });
    }
  };
  const cancel = async (message: PluginRunMessage) => {
    setNotice(null);
    const result = await cancelRunMessage({
      environmentId,
      input: { slug: run.slug, messageId: message.id },
    });
    if (!AsyncResult.isSuccess(result)) {
      setNotice({ action: "cancel", failure: mapSendFailure(result).failure });
    }
  };
  const editText = (next: string) => {
    if (next === text) return;
    setText(next);
    setClientRequestId((current) => nextRequestId(current, "edited"));
  };
  const editTo = (next: PluginRunRole) => {
    if (next === to) return;
    setTo(next);
    setClientRequestId((current) => nextRequestId(current, "edited"));
  };
  const reply = (question: string) => {
    editTo("supervisor");
    editText(applyReply(text, question));
  };

  const openRoleThread = (threadId: ThreadId) => {
    if (threadId === props.routeThreadId) {
      props.onShowThread();
      return;
    }
    selectDetail({
      name: "Thread",
      params: { environmentId, threadId, view: "thread" },
    });
  };
  const supervisorThreadId = run.roles.supervisor.threadId;
  const driverThreadId = run.roles.driver.threadId;
  const menuItems: AppBarMenuItem[] = [
    ...(supervisorThreadId === null
      ? []
      : [
          {
            id: "open-supervisor-thread",
            title: gt("Open supervisor thread"),
            icon: "text.bubble",
            onPress: () => openRoleThread(supervisorThreadId),
          },
        ]),
    ...(driverThreadId === null
      ? []
      : [
          {
            id: "open-driver-thread",
            title: gt("Open driver thread"),
            icon: "terminal",
            onPress: () => openRoleThread(driverThreadId),
          },
        ]),
  ];

  const contentMaxWidth =
    Platform.OS === "android"
      ? ANDROID_READING_MAX_WIDTH
      : layout.usesSplitView
        ? CHAT_CONTENT_MAX_WIDTH
        : undefined;
  const stale = status.stale;

  return (
    <ThreadScreenFallback
      header={
        <AppBar
          title={runTitle(run, live)}
          subtitle={environmentLabel}
          onBackToList={goBack}
          menus={
            menuItems.length === 0
              ? []
              : [{ title: gt("Run actions"), icon: "ellipsis", items: menuItems }]
          }
          hideBottomBorder
        />
      }
    >
      <View className="flex-1">
        {!usesNativeWorkspaceColumns ? <NativeLayoutObserver onChange={setScreenMetrics} /> : null}
        <RunStatusLine
          view={statusLine}
          environmentLabel={environmentLabel}
          now={viewContext.now}
        />
        <NativeScrollView
          className="flex-1"
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="interactive"
          contentContainerStyle={{
            paddingHorizontal: 16,
            paddingTop: 12,
            paddingBottom: composerHeight + 16,
          }}
        >
          <View
            className="w-full gap-3 self-center"
            style={{ maxWidth: contentMaxWidth, opacity: stale ? 0.5 : 1 }}
          >
            <RunAttentionList
              run={run}
              live={live}
              now={viewContext.now}
              disabled={stale || block !== null}
              onReply={reply}
            />
            <SegmentedControl
              role="tab"
              size="compact"
              options={[
                { value: "driver", label: gt("Driver") },
                { value: "supervisor", label: gt("Supervisor check-ins") },
              ]}
              selected={role}
              onSelect={setRole}
            />
            {availabilityMessage !== null ? (
              <Notice icon="exclamationmark.triangle" message={availabilityMessage} />
            ) : null}
            <RunFeed environmentId={environmentId} run={run} role={role} />
          </View>
        </NativeScrollView>
        <KeyboardStickyView
          pointerEvents="box-none"
          style={{ position: "absolute", bottom: 0, left: 0, right: 0, top: 0 }}
          offset={{ closed: 0, opened: composerBottomInset }}
        >
          <View
            pointerEvents={stale ? "none" : "box-none"}
            accessibilityState={stale ? { disabled: true } : undefined}
            onLayout={(event) => setComposerHeight(event.nativeEvent.layout.height)}
            style={{
              position: "absolute",
              bottom: controlInsets.bottom,
              left: controlInsets.left,
              right: controlInsets.right,
              paddingBottom: composerBottomInset,
              opacity: stale ? 0.5 : 1,
            }}
            className="bg-screen"
          >
            <View className="w-full self-center" style={{ maxWidth: contentMaxWidth }}>
              {notice !== null ? (
                <View className="px-3 pt-2">
                  <RunNoticeBanner
                    notice={notice}
                    disabled={sending || block !== null}
                    onSendAgain={() => void send()}
                  />
                </View>
              ) : null}
              <RunComposer
                to={to}
                onChangeTo={editTo}
                text={text}
                onChangeText={editText}
                block={block}
                rateLimitedUntil={rateLimitedUntil}
                sending={sending}
                onSend={() => void send()}
                outbox={run.messages}
                onRetry={(message) => void retry(message)}
                onCancel={(message) => void cancel(message)}
              />
            </View>
          </View>
        </KeyboardStickyView>
      </View>
    </ThreadScreenFallback>
  );
}
