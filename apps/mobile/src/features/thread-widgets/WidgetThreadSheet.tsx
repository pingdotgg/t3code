import { LegendList } from "@legendapp/list/react-native";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { scheduledTaskDestinationRows } from "@t3tools/client-runtime/scheduled-task-destination";
import {
  type WidgetPin,
  widgetKey,
  widgetThreadRef,
} from "@t3tools/client-runtime/thread-widgets/pins";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Haptics from "expo-haptics";
import { T, useGT, useMessages } from "gt-react-native";
import { useEffect, useEffectEvent, useState } from "react";
import { Platform, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { SelectionRow } from "../../components/ui/SelectionRow";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { useDestinationThreadShells, useQuietThreadShell } from "../../state/entities";
import { useThreadSearch } from "../../state/queries";
import { threadWidgets, useThreadWidgetPin } from "./threadWidgets";

/** Picks the thread a widget's messages go to, or starts one for it. */
export function WidgetThreadSheet({
  route,
}: StaticScreenProps<{
  readonly environmentId: string;
  readonly threadId: string;
  readonly widgetId: string;
}>) {
  const { environmentId, threadId, widgetId } = route.params;
  const gt = useGT();
  const navigation = useNavigation();
  const threadRef = scopeThreadRef(EnvironmentId.make(environmentId), ThreadId.make(threadId));
  const pin = useThreadWidgetPin(threadRef, widgetId);
  return (
    <View collapsable={false} className="flex-1 bg-sheet">
      <SheetHeader title={gt`Send messages to`} onClose={() => navigation.goBack()} />
      <ScreenContent avoidsKeyboard>
        {pin ? (
          <WidgetThreadChoices key={widgetKey(threadRef, pin.id)} threadRef={threadRef} pin={pin} />
        ) : pin === null ? (
          <Text className="m-6 text-sm text-foreground-muted">
            <T>This app cannot be shown.</T>
          </Text>
        ) : null}
      </ScreenContent>
    </View>
  );
}

function WidgetThreadChoices(props: {
  readonly threadRef: ScopedThreadRef;
  readonly pin: WidgetPin;
}) {
  const { threadRef, pin } = props;
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const [query, setQuery] = useState("");
  const [changing, setChanging] = useState(false);
  /** The thread the widget had when another was saved for it. */
  const [replaced, setReplaced] = useState<ThreadId | null>(null);
  const owner = useQuietThreadShell(threadRef);
  const shells = useDestinationThreadShells();
  const projectId = owner?.projectId ?? null;
  // Mounts older settled threads matching the query, which shells may leave out.
  useThreadSearch(
    projectId === null ? [] : [threadRef.environmentId],
    query,
    projectId === null
      ? { titlesOnly: true }
      : { titlesOnly: true, projectIdsByEnvironment: { [threadRef.environmentId]: [projectId] } },
  );
  const currentId = widgetThreadRef(threadRef, pin).threadId;
  const rows = scheduledTaskDestinationRows(shells, {
    environmentId: threadRef.environmentId,
    projectId,
    current: { id: threadRef.threadId, title: owner?.title ?? gt`This thread` },
    query,
    untitledTitle: gt`Untitled thread`,
  });
  const close = () => {
    if (navigation.isFocused()) navigation.goBack();
  };
  const leave = useEffectEvent(close);
  // The message box behind this follows the pin, so this closes once the pin has the new thread.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the server pushes the changed pin
  useEffect(() => {
    if (replaced !== null && replaced !== currentId) leave();
  }, [replaced, currentId]);
  const change = (save: () => Promise<void>, failed: string) => {
    if (changing) return;
    setChanging(true);
    save().then(
      () => setReplaced(currentId),
      (error: unknown) => {
        setChanging(false);
        Dialog.alert(failed, error instanceof Error ? error.message : undefined);
      },
    );
  };

  return (
    <LegendList
      renderScrollComponent={NativeScrollView}
      data={rows}
      keyExtractor={(row) => row.id}
      extraData={currentId}
      estimatedItemSize={56}
      recycleItems
      className="flex-1"
      contentInsetAdjustmentBehavior="automatic"
      automaticallyAdjustKeyboardInsets={Platform.OS === "ios"}
      keyboardDismissMode={Platform.OS === "ios" ? "interactive" : "on-drag"}
      keyboardShouldPersistTaps="handled"
      contentContainerStyle={{ padding: 16, paddingBottom: Math.max(insets.bottom, 16) + 16 }}
      ListHeaderComponent={
        <View className="gap-3 pb-4">
          <Button
            icon="plus"
            label={gt`New thread`}
            loading={changing}
            onPress={() =>
              change(() => threadWidgets.linkNew(threadRef, pin, m), gt`No thread created`)
            }
          />
          <TextInput
            value={query}
            onChangeText={setQuery}
            placeholder={gt`Search threads`}
            accessibilityLabel={gt`Search threads`}
            autoCorrect={false}
          />
        </View>
      }
      ListEmptyComponent={
        <Text className="p-5 text-center text-sm text-foreground-muted">
          <T>No matching threads</T>
        </Text>
      }
      renderItem={({ item, index }) => (
        <SelectionRow
          title={item.title}
          {...(item.id === threadRef.threadId ? { subtitle: gt`This thread` } : {})}
          selected={item.id === currentId}
          isFirst={index === 0}
          isLast={index === rows.length - 1}
          onPress={() => {
            void Haptics.selectionAsync();
            if (item.id === currentId) close();
            else {
              change(() => threadWidgets.link(threadRef, pin, item.id, m), gt`Thread not changed`);
            }
          }}
        />
      )}
    />
  );
}
