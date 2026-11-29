import { useAtomRefresh } from "@effect/atom-react";
import { formatDuration } from "@t3tools/shared/orchestrationTiming";
import type { EnvironmentId, PluginRun, PluginRunRole, ThreadId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { useGT } from "gt-react-native";
import { useState, type ReactElement } from "react";
import { Pressable, View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ErrorBanner } from "../../components/ui/ErrorBanner";
import {
  buildThreadFeed,
  createThreadFeedCache,
  type ThreadFeedActivity,
} from "../../lib/threadActivity";
import { SelectableMarkdownText } from "../../native/SelectableMarkdownText";
import { environmentThreads, useEnvironmentThread } from "../../state/threads";
import { useMarkdownPreviewStyles } from "../files/FileMarkdownPreview";
import { runRoleThreadId } from "./runPage.logic";
import { buildRunFeedRows, type RunFeedRow, type RunFeedView } from "./runScreen.logic";

const FEED_PAGE = 40;

const ACTIVITY_SYMBOLS: Record<ThreadFeedActivity["icon"], AppSymbolName> = {
  agent: "robot",
  alert: "exclamationmark.circle",
  browser: "safari",
  computer: "desktopcomputer",
  code: "chevron.left.forwardslash.chevron.right",
  check: "checkmark",
  command: "terminal",
  edit: "pencil",
  eye: "eye",
  globe: "globe",
  search: "magnifyingglass",
  stop: "stop.fill",
  hammer: "hammer",
  lock: "exclamationmark.shield",
  message: "bubble.left",
  warning: "exclamationmark.triangle",
  wrench: "wrench.and.screwdriver",
  zap: "bolt.circle",
};

function RunFeedMessage({ text }: { readonly text: string }) {
  const styles = useMarkdownPreviewStyles();
  return <SelectableMarkdownText markdown={text} textStyle={styles.nativeTextStyle} />;
}

function RunFeedRowView({ row }: { readonly row: RunFeedRow }) {
  const gt = useGT();
  switch (row.kind) {
    case "assistant":
      return (
        <View className="py-1.5">
          <RunFeedMessage text={row.text} />
        </View>
      );
    case "user":
      return row.fromSupervisor ? (
        <View className="my-2 gap-1 rounded-2xl bg-user-bubble px-3 py-2.5">
          <View className="flex-row items-center gap-1.5">
            <SymbolView
              name="arrow.turn.left.up"
              size={13}
              tintColorClassName="accent-foreground-muted"
            />
            <Text className="text-2xs text-foreground-muted">{gt("From supervisor")}</Text>
          </View>
          <Text selectable className="text-sm text-user-bubble-foreground">
            {row.text}
          </Text>
        </View>
      ) : (
        <View className="my-2 self-end rounded-[20px] bg-user-bubble px-3.5 py-2.5 max-w-[86%]">
          <Text selectable className="text-sm text-user-bubble-foreground">
            {row.text}
          </Text>
        </View>
      );
    case "work":
      return (
        <View className="min-h-8 flex-row items-center gap-2">
          <SymbolView
            name={ACTIVITY_SYMBOLS[row.icon]}
            size={14}
            tintColorClassName="accent-foreground-muted"
          />
          <Text
            className="min-w-0 flex-1 text-sm tabular-nums text-foreground-muted"
            numberOfLines={1}
          >
            {row.durationMs === null
              ? row.title
              : `${row.title} · ${formatDuration(row.durationMs)}`}
          </Text>
        </View>
      );
  }
}

function RunFeedState(props: { readonly children: string; readonly loading?: boolean }) {
  return (
    <View
      className="min-h-16 flex-row items-center justify-center gap-2 py-6"
      accessibilityState={props.loading ? { busy: true } : undefined}
    >
      {props.loading ? <AppActivityIndicator colorClassName="accent-icon-muted" /> : null}
      <Text className="text-sm text-foreground-muted">{props.children}</Text>
    </View>
  );
}

function RunFeedBody(props: {
  readonly role: PluginRunRole;
  readonly view: RunFeedView;
  readonly onRetry: () => void;
  readonly onShowEarlier: () => void;
}) {
  const gt = useGT();
  const { view } = props;
  switch (view.kind) {
    case "no-session":
      return (
        <RunFeedState>
          {props.role === "driver"
            ? gt("Driver has no session yet")
            : gt("Supervisor has no session yet")}
        </RunFeedState>
      );
    case "loading":
      return <RunFeedState loading>{gt("Loading…")}</RunFeedState>;
    case "empty":
      return <RunFeedState>{gt("No messages yet")}</RunFeedState>;
    case "error":
      return (
        <View className="gap-2">
          <ErrorBanner message={view.message} />
          <View className="flex-row justify-end">
            <Button
              label={gt("Retry")}
              accessibilityLabel={gt("Reload this feed")}
              icon="arrow.clockwise"
              size="compact"
              onPress={props.onRetry}
            />
          </View>
        </View>
      );
    case "rows":
      return (
        <View className="gap-0.5">
          {view.hiddenCount > 0 ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt("Show {count} earlier steps", { count: view.hiddenCount })}
              onPress={props.onShowEarlier}
              className="min-h-10 flex-row items-center gap-1.5 active:opacity-70"
            >
              <SymbolView
                name="chevron.up"
                size={14}
                tintColorClassName="accent-foreground-muted"
              />
              <Text className="font-t3-medium text-sm text-foreground-muted">
                {gt("Show {count} earlier steps", { count: view.hiddenCount })}
              </Text>
            </Pressable>
          ) : null}
          {view.rows.map((row) => (
            <RunFeedRowView key={row.id} row={row} />
          ))}
        </View>
      );
  }
}

function RunThreadFeed(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly role: PluginRunRole;
  readonly supervisorThreadIds: ReadonlySet<ThreadId>;
}) {
  const gt = useGT();
  const state = useEnvironmentThread(props.environmentId, props.threadId);
  const reload = useAtomRefresh(environmentThreads.stateAtom(props.environmentId, props.threadId));
  const [feedCache] = useState(createThreadFeedCache);
  const [limit, setLimit] = useState(FEED_PAGE);
  const projection = Option.getOrNull(state.data);
  const readError = Option.getOrNull(state.error);
  // A failed refresh keeps showing the transcript it already has.
  const error =
    projection !== null
      ? null
      : (readError ?? (state.status === "deleted" ? gt("This thread could not be loaded.") : null));
  const entries =
    projection !== null
      ? buildThreadFeed(projection.visibleTurnItems, {
          attempts: projection.attempts,
          nodes: projection.nodes,
          cache: feedCache,
        })
      : state.status === "live"
        ? []
        : null;
  const view = buildRunFeedRows({
    role: props.role,
    threadId: props.threadId,
    entries,
    error,
    supervisorThreadIds: props.supervisorThreadIds,
    limit,
  });
  return (
    <RunFeedBody
      role={props.role}
      view={view}
      onRetry={reload}
      onShowEarlier={() => setLimit((current) => current + FEED_PAGE)}
    />
  );
}

/** A read-only feed of one role's current session; mount it only for the selected role. */
export function RunFeed(props: {
  readonly environmentId: EnvironmentId;
  readonly run: PluginRun;
  readonly role: PluginRunRole;
}): ReactElement {
  const threadId = runRoleThreadId(props.run, props.role);
  if (threadId === null) {
    return (
      <RunFeedBody
        role={props.role}
        view={{ kind: "no-session" }}
        onRetry={() => {}}
        onShowEarlier={() => {}}
      />
    );
  }
  return (
    <RunThreadFeed
      key={threadId}
      environmentId={props.environmentId}
      threadId={threadId}
      role={props.role}
      supervisorThreadIds={new Set(props.run.roles.supervisor.threadIds)}
    />
  );
}
