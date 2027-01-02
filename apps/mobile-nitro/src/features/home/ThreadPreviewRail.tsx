import { useAtomValue } from "@effect/atom-react";
import {
  threadListPreviews,
  type ThreadListPreview,
  type ThreadListPreviewInput,
} from "@t3tools/client-runtime/state/thread-list";
import { projectMonogram } from "@t3tools/shared/projectMonogram";
import { Text, View } from "nitro-ui-renderer";
import { createContext, useContext, useLayoutEffect, useState, type ReactNode } from "react";

import { useMessages } from "../../i18n/messages.ts";
import type { PendingTask } from "../../state/newChat.ts";
import { staleThreadRowEnvironmentIdsAtom } from "../../state/threads.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useListBottomPadding } from "../../ui/bottomInsets.ts";
import { useTheme } from "../../ui/theme.ts";
import { ThreadPreviewWidthContext } from "../thread/embedWidth.ts";
import { ThreadGroupIcon } from "./ThreadGroupEditSheet.tsx";
import { FOLDER_DOT_COLOR } from "./ThreadListParts.tsx";
import { threadCardStatus, useCaptainRowContext } from "./ThreadListRow.tsx";

const EMPTY: readonly ThreadListPreview[] = [];
const PreviewRows = createContext(EMPTY);
const PreviewTarget = createContext<((rows: readonly ThreadListPreview[]) => void) | null>(null);

export function ThreadPreviewProvider(props: {
  readonly enabled: boolean;
  readonly children: ReactNode;
}) {
  const [rows, setRows] = useState(EMPTY);
  return (
    <PreviewTarget.Provider value={props.enabled ? setRows : null}>
      <PreviewRows.Provider value={props.enabled ? rows : EMPTY}>
        {props.children}
      </PreviewRows.Provider>
    </PreviewTarget.Provider>
  );
}

export function useThreadPreviews(
  active: boolean,
  {
    items,
    selectedThreadKey,
    isPendingTaskSelected,
    jumpHintByKey,
    onOpen,
    onToggleGroup,
  }: ThreadListPreviewInput<PendingTask>,
) {
  const publish = useContext(PreviewTarget);
  // The native split puts the list and its previews in separate view hierarchies.
  useLayoutEffect(() => {
    if (!active || !publish) return;
    publish(
      threadListPreviews({
        items,
        selectedThreadKey,
        isPendingTaskSelected,
        jumpHintByKey,
        onOpen,
        onToggleGroup,
      }),
    );
    return () => publish(EMPTY);
  }, [
    active,
    publish,
    items,
    selectedThreadKey,
    isPendingTaskSelected,
    jumpHintByKey,
    onOpen,
    onToggleGroup,
  ]);
}

function PreviewButton({ item }: { readonly item: ThreadListPreview }) {
  const theme = useTheme();
  const m = useMessages();
  const { heading, title, selected, row, hint } = item;
  const syncing = useAtomValue(
    staleThreadRowEnvironmentIdsAtom,
    (ids) => row !== undefined && ids.has(row.thread.environmentId),
  );
  const captain = useCaptainRowContext(row?.thread);
  const card = row && threadCardStatus(row.thread, row.wokeAt, { selected, syncing, ...captain });
  const badge = card?.entry;
  return (
    <Pressable
      onPress={item.onPress}
      accessibilityTitle={badge ? `${title}, ${m(badge.label)}` : title}
      layout={{ height: 48, alignItems: "center", justifyContent: "center" }}
    >
      {row?.outline ? (
        <View
          layout={{
            position: "absolute",
            left: 4,
            top: 0,
            bottom: row.groupEnd ? 24 : 0,
            width: 1,
          }}
          style={{ background: theme.drawerBorder }}
        />
      ) : null}
      <View
        layout={{ width: 36, height: 36, alignItems: "center", justifyContent: "center" }}
        style={{
          cornerRadius: 12,
          background: selected ? theme.threadSelected : theme.secondaryFill,
        }}
      >
        {heading?.group.icon ? (
          <ThreadGroupIcon icon={heading.group.icon} size={22} />
        ) : (
          <Text
            numberOfLines={1}
            fontSize={14}
            fontWeight="medium"
            color={selected ? theme.threadSelectedForeground : theme.secondaryFillForeground}
          >
            {projectMonogram(title)}
          </Text>
        )}
      </View>
      {heading ? (
        <View
          layout={{ position: "absolute", right: 0, alignItems: "center" }}
          style={{ background: theme.drawer, cornerRadius: 8 }}
        >
          <Text fontSize={12} color={theme.drawerForegroundMuted}>
            {`${heading.count}${heading.partial ? "+" : ""}`}
          </Text>
          <Icon
            name={heading.collapsed ? "chevron.right" : "chevron.down"}
            size={10}
            color={theme.drawerForegroundMuted}
          />
        </View>
      ) : null}
      {heading?.dot ? (
        <View
          layout={{ position: "absolute", bottom: 4, left: 8, width: 8, height: 8 }}
          style={{ cornerRadius: 4, background: FOLDER_DOT_COLOR[heading.dot](theme) }}
        />
      ) : null}
      {hint ? (
        <View
          layout={{ position: "absolute", right: 4, top: 0 }}
          style={{ background: theme.secondaryFill, cornerRadius: 6 }}
        >
          <Text fontSize={12} color={theme.secondaryFillForeground}>
            {hint}
          </Text>
        </View>
      ) : badge ? (
        <View
          layout={{ position: "absolute", right: 4, bottom: 2 }}
          style={
            card?.status === "approval" ? undefined : { background: theme.drawer, cornerRadius: 8 }
          }
        >
          <Icon name={badge.icon} size={15} color={badge.color(theme)} />
        </View>
      ) : null}
    </Pressable>
  );
}

const RAIL_WIDTH = 60;

function PreviewRail({ rows }: { readonly rows: readonly ThreadListPreview[] }) {
  const theme = useTheme();
  const paddingBottom = useListBottomPadding(6, 0);
  return (
    <View layout={{ width: RAIL_WIDTH }} style={{ background: theme.drawer }}>
      <ScrollPage lazy safeArea={false} paddingTop={6} paddingBottom={paddingBottom}>
        {rows.map((item) => (
          <PreviewButton key={item.key} item={item} />
        ))}
      </ScrollPage>
      <View
        layout={{ position: "absolute", top: 0, right: 0, bottom: 0, width: 1 }}
        style={{ background: theme.drawerBorder }}
      />
    </View>
  );
}

export function ThreadPreviewDetail(props: {
  readonly active: boolean;
  readonly children: ReactNode;
}) {
  const rows = useContext(PreviewRows);
  const visible = props.active && rows.length > 0;
  return (
    <View layout={{ flex: 1, flexDirection: "row" }}>
      {visible ? <PreviewRail rows={rows} /> : null}
      <View layout={{ flex: 1 }}>
        <ThreadPreviewWidthContext.Provider value={visible ? RAIL_WIDTH : 0}>
          {props.children}
        </ThreadPreviewWidthContext.Provider>
      </View>
    </View>
  );
}
