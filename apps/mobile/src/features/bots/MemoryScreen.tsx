/* oxlint-disable t3code/no-untranslated-copy -- the fork's Bots UI stays English until its words join the catalogs (FORK.md) */
// The owner's memory on the phone (fork/workflows/BOTS.md, "The owner's memory"): what bots were asked, answered, saw
// through MCP servers and chose to keep, newest first, with the recording switch, delete one, and what deleting can't
// reach. Item text can quote mail and web pages, so it is plain text, never markdown; the screen leaves the app
// switcher's snapshot covered (privacyCover.ts).
import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { type BotMemoryItem, type BotsMemoryListResult, EnvironmentId } from "@t3tools/contracts";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { AsyncResult } from "effect/reactivity";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { LegendList } from "@legendapp/list/react-native";
import { Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { RelativeTime } from "../../components/RelativeTime";
import { AppBar } from "../../components/ui/AppBar";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Chip } from "../../components/ui/Chip";
import * as Dialog from "../../components/ui/Dialog";
import { EmptyState } from "../../components/ui/EmptyState";
import { IconButton } from "../../components/ui/IconButton";
import { NativeSwitch } from "../../components/ui/NativeSwitch";
import { useEnvironmentPresentation } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  COLLAPSED_LINES,
  deletedNote,
  MEMORY_CANT_REACH,
  memoryCountLabel,
  memoryEmptyCopy,
  memoryRecordingLine,
  memoryRowLabels,
  memoryScreenState,
  withNextPage,
  withoutItem,
} from "./memoryScreenModel";
import { usePrivacyCover } from "./privacyCover";

export type MemoryParams = { readonly environmentId: string };

const PAGE = 50;

const failureText = (result: AsyncResult.AsyncResult<unknown, unknown>) => {
  const error = squashAtomCommandFailure(result as never);
  return error instanceof Error ? error.message : String(error);
};

function MemoryRow(props: {
  readonly item: BotMemoryItem;
  readonly canDelete: boolean;
  readonly onDelete: (item: BotMemoryItem) => void;
}) {
  const { item } = props;
  const labels = memoryRowLabels(item);
  const [open, setOpen] = useState(false);
  return (
    <Pressable
      accessible={false}
      onLongPress={props.canDelete ? () => props.onDelete(item) : undefined}
      className="gap-2 border-b border-separator px-5 py-3"
    >
      <View className="flex-row items-start gap-2">
        <View className="flex-1 flex-row flex-wrap items-center gap-1.5">
          <Text textRole="caption" className="font-t3-bold text-foreground">
            {labels.kind}
          </Text>
          <Text textRole="caption" className="text-foreground">
            {labels.bot}
          </Text>
          <Text textRole="caption" className="text-foreground-muted">
            {labels.project}
          </Text>
          <Text textRole="caption" className="text-foreground-muted">
            <RelativeTime timestamp={item.at} />
          </Text>
          {labels.sources.map((source) => (
            <Chip
              key={source.label}
              size="small"
              label={source.label}
              accessibilityLabel={source.why ?? source.label}
              onPress={
                source.why === null ? undefined : () => Dialog.alert("Any server", source.why)
              }
            />
          ))}
          {labels.redacted === null ? null : (
            <Text textRole="caption" className="font-t3-bold text-warning-foreground">
              {labels.redacted}
            </Text>
          )}
        </View>
        {props.canDelete ? (
          <IconButton
            accessibilityLabel="Delete item"
            icon="trash"
            onPress={() => props.onDelete(item)}
          />
        ) : null}
      </View>
      {/* Plain text: an item can quote mail and web pages, so it is never parsed as markdown. */}
      <Text
        selectable
        testID="memory-text"
        numberOfLines={labels.long && !open ? COLLAPSED_LINES : undefined}
        className="text-foreground"
      >
        {item.text}
      </Text>
      {labels.long ? (
        <Button
          size="compact"
          tone="text"
          label={open ? "Show less" : "Show more"}
          onPress={() => setOpen((was) => !was)}
        />
      ) : null}
    </Pressable>
  );
}

export function MemoryScreen(props: StaticScreenProps<MemoryParams>) {
  const environmentId = EnvironmentId.make(props.route.params.environmentId);
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const covered = usePrivacyCover();
  const environment = useEnvironmentPresentation(environmentId).presentation;
  const connected = environment?.connection.phase === "connected";
  const canOperate = useAtomValue(serverEnvironment.listBotMemory.permissionAtom(environmentId));
  const listBotMemory = useAtomCommand(serverEnvironment.listBotMemory, { reportFailure: false });
  const setRecording = useAtomCommand(serverEnvironment.setBotMemoryRecording, {
    reportFailure: false,
  });
  const deleteBotMemory = useAtomCommand(serverEnvironment.deleteBotMemory, {
    reportFailure: false,
  });

  const [generation, setGeneration] = useState(0);
  const [list, setList] = useState<BotsMemoryListResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pageError, setPageError] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [switching, setSwitching] = useState(false);
  const listVersionRef = useRef(0);

  const readFirst = useEffectEvent((_generation: number) => {
    void listBotMemory({ environmentId, input: { limit: PAGE } }).then((result) => {
      if (AsyncResult.isFailure(result)) {
        if (!isAtomCommandInterrupted(result)) setError(failureText(result));
        return;
      }
      listVersionRef.current += 1;
      setError(null);
      setPageError(null);
      setList(result.value);
    });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the list is read through a guarded command, not a query: it reads when the screen opens, reconnects, or the owner refreshes
  useEffect(() => {
    if (canOperate && connected) readFirst(generation);
  }, [canOperate, connected, generation]);

  const loadMore = () => {
    if (list === null || list.next === null || loadingMore || !connected) return;
    const version = listVersionRef.current;
    setLoadingMore(true);
    setPageError(null);
    void listBotMemory({ environmentId, input: { before: list.next, limit: PAGE } }).then(
      (result) => {
        setLoadingMore(false);
        if (listVersionRef.current !== version) return;
        if (AsyncResult.isFailure(result)) {
          if (!isAtomCommandInterrupted(result)) setPageError(failureText(result));
          return;
        }
        setList((was) => (was === null ? was : withNextPage(was, result.value)));
      },
    );
  };

  const onRecording = (enabled: boolean) => {
    if (switching) return;
    setSwitching(true);
    void setRecording({ environmentId, input: { enabled } }).then((result) => {
      setSwitching(false);
      if (AsyncResult.isFailure(result)) {
        Dialog.alert("Recording wasn't changed", failureText(result));
        return;
      }
      setList((was) => (was === null ? was : { ...was, recording: result.value.recording }));
    });
  };

  const onDelete = (item: BotMemoryItem) =>
    Dialog.confirm({
      title: "Delete this item?",
      message:
        "It's removed from the memory and overwritten in the database. What deleting can't reach keeps its copies.",
      confirmText: "Delete",
      destructive: true,
      onConfirm: () => {
        void deleteBotMemory({ environmentId, input: { key: item.key } }).then((result) => {
          if (AsyncResult.isFailure(result)) {
            Dialog.alert("Couldn't delete it", failureText(result));
            return;
          }
          setList((was) => (was === null ? was : withoutItem(was, item.key, result.value.removed)));
          const note = deletedNote(result.value.walCleared);
          if (note !== null) Dialog.alert("Deleted", note);
        });
      },
    });

  const state = memoryScreenState({ list, error, canOperate, connected });
  const appBar = (
    <AppBar
      title="Memory"
      subtitle={state.kind === "ready" ? memoryCountLabel(state.list) : null}
      onBack={() => {
        if (navigation.canGoBack()) navigation.goBack();
      }}
      refresh={{
        accessibilityLabel: "Refresh memory",
        disabled: !connected || !canOperate,
        onPress: () => setGeneration((n) => n + 1),
      }}
    />
  );

  const header =
    state.kind === "ready" ? (
      <View className="gap-3 px-5 pb-3 pt-2">
        <View className="flex-row items-center justify-between gap-3">
          <Text className="font-t3-bold text-foreground">Recording</Text>
          <NativeSwitch
            accessibilityLabel="Recording"
            value={state.list.recording}
            disabled={switching || state.offline}
            onValueChange={onRecording}
          />
        </View>
        <Text textRole="caption" className="text-foreground-muted">
          {memoryRecordingLine(state.list.recording)}
        </Text>
        <View className="gap-1 rounded-xl bg-subtle px-4 py-3">
          <Text textRole="caption" className="font-t3-bold text-foreground">
            What deleting can't reach
          </Text>
          <Text textRole="caption" className="text-foreground-muted">
            {MEMORY_CANT_REACH}
          </Text>
        </View>
        {state.offline ? (
          <Text textRole="caption" className="text-foreground-muted">
            Not connected: this is the last list it sent. Deleting and recording come back when it
            reconnects.
          </Text>
        ) : null}
      </View>
    ) : null;

  const body = (() => {
    switch (state.kind) {
      case "noAccess":
        return (
          <EmptyState
            variant="plain"
            title="Memory needs operate access"
            detail="The owner's memory holds what bots saw in mail, calendars and other servers, so reading it needs the same access as changing it."
          />
        );
      case "offline":
        return (
          <EmptyState
            variant="plain"
            title="Not connected"
            detail="The memory shows when this server reconnects."
          />
        );
      case "error":
        return (
          <EmptyState
            variant="plain"
            title="The memory couldn't be read"
            detail={state.message}
            actionLabel="Try again"
            onAction={() => setGeneration((n) => n + 1)}
          />
        );
      case "loading":
        return <EmptyState variant="plain" title="Reading…" detail="" />;
      case "ready":
        return (
          <LegendList
            renderScrollComponent={NativeScrollView}
            data={state.list.items}
            keyExtractor={(item) => item.key}
            extraData={{ offline: state.offline, count: state.list.items.length, pageError }}
            estimatedItemSize={120}
            // A row keeps whether it is expanded: remounted for another item, never reused.
            recycleItems={false}
            className="flex-1"
            contentInsetAdjustmentBehavior="automatic"
            ListHeaderComponent={header ?? undefined}
            ListFooterComponent={
              pageError === null ? undefined : (
                <View className="items-start gap-2 px-5 py-3">
                  <Text
                    accessibilityRole="alert"
                    textRole="caption"
                    className="text-danger-foreground"
                  >
                    {pageError}
                  </Text>
                  <Button size="compact" label="Try again" onPress={loadMore} />
                </View>
              )
            }
            ListEmptyComponent={
              <EmptyState variant="plain" {...memoryEmptyCopy(state.list.recording)} />
            }
            renderItem={({ item }) => (
              <MemoryRow item={item} canDelete={!state.offline} onDelete={onDelete} />
            )}
            onEndReached={loadMore}
            onEndReachedThreshold={0.5}
            contentContainerStyle={{ paddingBottom: insets.bottom + 48 }}
          />
        );
    }
  })();

  return (
    <View className="flex-1 bg-screen">
      {appBar}
      {body}
      {covered ? (
        // Drawn over everything while the app isn't active, so iOS's app switcher shows no item text.
        <View testID="memory-privacy-cover" className="absolute inset-0 bg-screen" />
      ) : null}
    </View>
  );
}
