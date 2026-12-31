import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { scheduledTaskDestinationRows } from "@t3tools/client-runtime/scheduled-task-destination";
import { quietThreadShellList } from "@t3tools/client-runtime/state/threads";
import { type WidgetPin, widgetThreadRef } from "@t3tools/client-runtime/thread-widgets/pins";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg } from "gt-i18n";
import { useNavigation, useRoute } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";
import { useEffect, useEffectEvent, useState } from "react";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { useThreadSearch } from "../../state/threadList.ts";
import { environmentThreadShells } from "../../state/threads.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert, dismissKeyboard } from "../../ui/uikit.ts";
import { ListMessage } from "../forge/ForgeUI.tsx";
import { ChoiceRow } from "../settings/controls.tsx";
import { threadWidgets, useThreadWidgetPin } from "./threadWidgets.ts";

// Only this screen reads it, so it reseeds from live rows each time the screen opens.
const threadChoicesAtom = quietThreadShellList(environmentThreadShells.threadShellsAtom);

/** Picks the thread a widget's messages go to, or starts one for it. */
export function WidgetThreadScreen() {
  const theme = useTheme();
  const m = useMessages();
  const { environmentId, threadId, widgetId } = useRoute()
    .params as DetailRoutes["ThreadWidgetThread"];
  const threadRef = scopeThreadRef(environmentId, threadId);
  const pin = useThreadWidgetPin(threadRef, widgetId);
  const [query, setQuery] = useState("");
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar
        itemStyle="standard"
        title={{ text: m(msg("Send messages to")) }}
        search={{ placeholder: m(msg("Search threads")), onChange: setQuery, debounceMs: 150 }}
      />
      {pin ? (
        <WidgetThreadChoices threadRef={threadRef} pin={pin} query={query} />
      ) : pin === null ? (
        <ListMessage icon="pin.slash" title={m(msg("This app cannot be shown."))} />
      ) : null}
    </View>
  );
}

function WidgetThreadChoices(props: {
  readonly threadRef: ScopedThreadRef;
  readonly pin: WidgetPin;
  readonly query: string;
}) {
  const { threadRef, pin, query } = props;
  const m = useMessages();
  const navigation = useNavigation();
  const [changing, setChanging] = useState(false);
  /** The thread the widget had when another was saved for it. */
  const [replaced, setReplaced] = useState<ThreadId | null>(null);
  const owner = useAtomValue(environmentThreadShells.quietThreadShellAtom(threadRef));
  const shells = useAtomValue(threadChoicesAtom);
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
    current: { id: threadRef.threadId, title: owner?.title ?? m(msg("This thread")) },
    query,
    untitledTitle: m(msg("Untitled thread")),
  });
  const close = () => {
    if (navigation.isFocused()) navigation.goBack();
  };
  const leave = useEffectEvent(close);
  // The message box behind this follows the pin, so this closes once the pin has the new thread.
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
        alert(failed, error instanceof Error ? error.message : "");
      },
    );
  };
  return (
    <ScrollPage paddingTop={16} paddingBottom={28} gap={16} paddingHorizontal={16}>
      <Button
        key="new"
        fullWidth
        icon="plus"
        label={m(msg("New thread"))}
        disabled={changing}
        onPress={() =>
          change(() => threadWidgets.linkNew(threadRef, pin, mNow), mNow(msg("No thread created")))
        }
      />
      {rows.length === 0 ? (
        <ListMessage key="empty" icon="bubble.left" title={m(msg("No matching threads"))} />
      ) : (
        <GroupedSection key="list">
          {rows.map((row) => (
            <ChoiceRow
              key={row.id}
              title={row.title}
              {...(row.id === threadRef.threadId ? { description: m(msg("This thread")) } : {})}
              selected={row.id === currentId}
              onPress={() => {
                dismissKeyboard();
                if (row.id === currentId) close();
                else {
                  change(
                    () => threadWidgets.link(threadRef, pin, row.id, mNow),
                    mNow(msg("Thread not changed")),
                  );
                }
              }}
            />
          ))}
        </GroupedSection>
      )}
    </ScrollPage>
  );
}
