import { useAtomValue } from "@effect/atom-react";
import {
  relativeTime,
  changeThreadSwipe,
  hasDefaultThreadSwipes,
  DEFAULT_THREAD_SWIPES,
  THREAD_SWIPE_ACTIONS,
} from "@t3tools/client-runtime/state/thread-list";
import type { ThreadListProvider } from "@t3tools/client-runtime/state/thread-list-environments";
import { resolveThreadProviderInstance } from "@t3tools/client-runtime/state/thread-provider-instance";
import { resolveThreadActivityTimestamp } from "@t3tools/client-runtime/state/thread-sort";
import {
  isDefaultSidebarRowLayout,
  MOBILE_DEFAULT_STORED_LAYOUT,
  resolveSidebarRowLayout,
  setSidebarRowLineKept,
  sidebarRowLayoutEditedAt,
  storedSidebarRowLayout,
  withoutSidebarRowItem,
  type SidebarRowLayout,
} from "@t3tools/client-runtime/thread-row-layout";
import {
  previewThreads,
  seededPreviewRandom,
} from "@t3tools/client-runtime/thread-row-preview-threads";
import { EnvironmentId, ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import { msg } from "gt-i18n";
import { Fragment, type ReactNode, useEffect, useMemo, useState } from "react";
import { ScrollView, ScrollViewContent, Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { preferencesAtom, readPreferences, savePreferences } from "../../state/preferences.ts";
import { threadListEnvironmentsAtom, workspaceConnections } from "../../state/threadList.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { threadCardLines } from "../home/ThreadListRow.tsx";
import { ThreadRowLayoutLanes } from "./ThreadRowLayoutLanes.tsx";
import { SettingsPage } from "./controls.tsx";

const SAMPLE_ENVIRONMENT_ID = EnvironmentId.make("thread-rows-sample");
const FALLBACK_PROVIDER_INSTANCE_ID = ProviderInstanceId.make("codex");
const FALLBACK_PROVIDERS: ReadonlyArray<ThreadListProvider> = [
  {
    instanceId: FALLBACK_PROVIDER_INSTANCE_ID,
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    displayName: "Codex",
    accentColor: undefined,
    iconUrl: undefined,
  },
];
const SKETCH_ROWS = [
  { key: "full", lines: [true, true, true] },
  { key: "title-only", lines: [false, true, false] },
  { key: "no-last-line", lines: [true, true, false] },
] as const;
const SKETCH_LINE_SLOTS = [
  { name: "project", width: 40 },
  { name: "title", width: 80 },
  { name: "details", width: 60 },
] as const;

function HeightSketch(props: { readonly sameHeight: boolean }) {
  const theme = useTheme();
  return (
    <View
      layout={{ gap: 4, padding: 8 }}
      style={{ background: theme.screen, cornerRadius: 12, cornerCurve: "continuous" }}
    >
      {SKETCH_ROWS.map(({ key, lines }) => (
        <View
          key={key}
          layout={{ gap: 4, paddingLeft: 8, paddingRight: 8, paddingTop: 6, paddingBottom: 6 }}
          style={{ background: theme.subtle, cornerRadius: 6 }}
        >
          {SKETCH_LINE_SLOTS.map((slot, lineIndex) => {
            const present = lines[lineIndex] === true;
            if (!present && !props.sameHeight) return null;
            return (
              <View
                key={`${key}:${slot.name}`}
                layout={{ height: 4, width: `${slot.width}%` }}
                style={{
                  background: present
                    ? lineIndex === 1
                      ? theme.secondary
                      : theme.tertiary
                    : theme.screenClear,
                  cornerRadius: 2,
                }}
              />
            );
          })}
        </View>
      ))}
    </View>
  );
}

function HeightChoiceCard(props: {
  readonly label: string;
  readonly sameHeight: boolean;
  readonly selected: boolean;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  return (
    <Pressable
      onPress={props.onPress}
      layout={{ flex: 1, justifyContent: "space-between", gap: 10, padding: 12, borderWidth: 2 }}
      style={{
        background: theme.groupedCard,
        cornerRadius: 20,
        cornerCurve: "continuous",
        borderColor: props.selected ? theme.primary : theme.screenClear,
      }}
    >
      <HeightSketch sameHeight={props.sameHeight} />
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <View
          layout={{
            width: 20,
            height: 20,
            justifyContent: "center",
            alignItems: "center",
            borderWidth: props.selected ? 0 : 1.5,
          }}
          style={{
            background: props.selected ? theme.primary : theme.screenClear,
            borderColor: theme.tertiary,
            cornerRadius: 10,
          }}
        >
          {props.selected ? (
            <Icon name="checkmark" size={11} color={theme.primaryForeground} />
          ) : null}
        </View>
        <Text
          fontSize={14}
          fontWeight={props.selected ? "semibold" : "medium"}
          color={props.selected ? theme.foreground : theme.secondary}
          numberOfLines={2}
          layout={{ flexShrink: 1 }}
        >
          {props.label}
        </Text>
      </View>
    </Pressable>
  );
}

function ThreadRowsPreview(props: { readonly children: ReactNode }) {
  return (
    <GroupedSection>
      <ScrollView
        layout={{ flex: 0, height: 320 }}
        isNestedScrollingEnabled
        contentInsetAdjustmentBehavior="never"
      >
        <ScrollViewContent>{props.children}</ScrollViewContent>
      </ScrollView>
    </GroupedSection>
  );
}

export function ThreadRowsScreen() {
  const m = useMessages();
  const theme = useTheme();
  const preferences = useAtomValue(preferencesAtom);
  const swipes = preferences.threadSwipes;
  const swipeLabels = {
    settle: m(msg({ context: "verb, thread action" })`Settle`),
    pin: m(msg({ context: "verb, thread action" })`Pin`),
    "copy-thread": m(msg("Copy thread")),
    "mark-unread": m(msg("Mark unread")),
    snooze: m(msg({ context: "verb, thread action" })`Snooze`),
  };
  const swipeRows = [
    { slot: "full", title: m(msg("Full swipe")), choices: THREAD_SWIPE_ACTIONS },
    {
      slot: "secondary",
      title: m(msg("Second button")),
      choices: THREAD_SWIPE_ACTIONS.filter((id) => id !== swipes.full),
    },
  ] as const;
  const layout = resolveSidebarRowLayout(preferences.threadRowLayout, MOBILE_DEFAULT_STORED_LAYOUT);
  const rowLayout = withoutSidebarRowItem(layout, "terminals");
  const isDefault = isDefaultSidebarRowLayout(layout, MOBILE_DEFAULT_STORED_LAYOUT);
  const sameHeight = layout.keepLines.length > 0;

  const edit = (change: (current: SidebarRowLayout) => SidebarRowLayout) => {
    const saved = readPreferences();
    const current = resolveSidebarRowLayout(saved.threadRowLayout, MOBILE_DEFAULT_STORED_LAYOUT);
    const next = change(current);
    void savePreferences({
      threadRowLayout: storedSidebarRowLayout(next, MOBILE_DEFAULT_STORED_LAYOUT),
      threadRowLayoutSetAt: sidebarRowLayoutEditedAt(
        saved.threadRowLayoutSetAt,
        new Date().toISOString(),
      ),
    });
  };

  const setSameHeight = (value: boolean) =>
    edit((current) =>
      setSidebarRowLineKept(setSidebarRowLineKept(current, "middle", value), "bottom", value),
    );

  // The shared sample threads cover every status; Randomize draws a mix the layout was not tuned for.
  const environments = useAtomValue(workspaceConnections.environmentsAtom);
  const listEnvironments = useAtomValue(threadListEnvironmentsAtom);
  const [several, setSeveral] = useState<boolean | null>(null);
  const [seed, setSeed] = useState<number | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [previewNow] = useState(() => Date.now());
  const primaryEnvironment = environments[0];
  const primaryProviders =
    primaryEnvironment === undefined
      ? undefined
      : listEnvironments.providersByEnvironmentId.get(primaryEnvironment.environmentId);
  const previewProviders =
    primaryProviders !== undefined && primaryProviders.length > 0
      ? primaryProviders
      : FALLBACK_PROVIDERS;
  const localMachine =
    (primaryEnvironment === undefined
      ? undefined
      : listEnvironments.machineByEnvironmentId.get(primaryEnvironment.environmentId)) ?? "server";
  const localLabel =
    primaryEnvironment?.environmentLabel ?? m(msg({ context: "sample machine name" })`Workstation`);
  const remoteLabel = m(msg({ context: "sample machine name" })`Studio Mac`);
  const showsEnvironments = several ?? environments.length > 1;
  const [belowFoldReady, setBelowFoldReady] = useState(false);
  useEffect(() => {
    const id = requestAnimationFrame(() => setBelowFoldReady(true));
    return () => cancelAnimationFrame(id);
  }, []);
  const previewProviderInstanceId =
    previewProviders[0]?.instanceId ?? FALLBACK_PROVIDER_INSTANCE_ID;
  const samples = useMemo(
    () =>
      previewThreads({
        environmentId: SAMPLE_ENVIRONMENT_ID,
        providerInstanceId: previewProviderInstanceId,
        resolve: m,
        now: previewNow,
        random: seed === null ? null : seededPreviewRandom(seed),
      }),
    [previewProviderInstanceId, m, previewNow, seed],
  );
  const randomizeLabel = m(msg({ context: "make a new random set of sample threads" })`Randomize`);

  return (
    <SettingsPage>
      <View layout={{ gap: 8 }}>
        <View
          layout={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            paddingLeft: 20,
            paddingRight: 12,
          }}
        >
          <Text fontSize={15} color={theme.secondary}>
            {m(msg({ context: "sample of how thread rows look" })`Preview`)}
          </Text>
          <Pressable
            onPress={() => setSeed(Math.floor(Math.random() * 2 ** 32))}
            layout={{ flexDirection: "row", alignItems: "center", gap: 4, padding: 8 }}
          >
            <Icon name="arrow.clockwise" size={13} color={theme.primaryText} />
            <Text fontSize={14} fontWeight="medium" color={theme.primaryText}>
              {randomizeLabel}
            </Text>
          </Pressable>
        </View>
        <View layout={{ flexDirection: "row", gap: 8 }}>
          {([false, true] as const).map((value) => {
            const active = showsEnvironments === value;
            return (
              <Pressable
                key={String(value)}
                onPress={() => setSeveral(value)}
                layout={{
                  flex: 1,
                  alignItems: "center",
                  paddingLeft: 12,
                  paddingRight: 12,
                  paddingTop: 6,
                  paddingBottom: 6,
                  borderWidth: 1,
                }}
                style={{
                  background: theme.groupedCard,
                  cornerRadius: 16,
                  borderColor: active ? theme.primary : theme.screenClear,
                }}
              >
                <Text
                  fontSize={13}
                  fontWeight={active ? "bold" : "medium"}
                  color={active ? theme.foreground : theme.muted}
                  numberOfLines={1}
                  iosRenderer="core-text"
                >
                  {value ? m(msg("Multiple environments")) : m(msg("One environment"))}
                </Text>
              </Pressable>
            );
          })}
        </View>
        <ThreadRowsPreview>
          {samples.map((sample) => {
            const selected = sample.thread.id === selectedId;
            return (
              <Pressable
                key={sample.thread.id}
                onPress={() => setSelectedId(selected ? null : sample.thread.id)}
                layout={{
                  paddingLeft: 18,
                  paddingRight: 18,
                  paddingTop: 10,
                  paddingBottom: 10,
                }}
                style={{ background: selected ? theme.splitSelection : theme.groupedCard }}
              >
                {threadCardLines(
                  {
                    thread: sample.thread,
                    wokeAt: sample.wokeAt,
                    pinned: sample.pinned,
                    hasQueuedMessages: false,
                    timeLabel: relativeTime(
                      resolveThreadActivityTimestamp(sample.thread) ?? sample.thread.createdAt,
                      previewNow,
                      m,
                    ),
                    context: {
                      project: sample.project,
                      projectIconFallbacks: undefined,
                      environmentLabel: showsEnvironments
                        ? sample.remote
                          ? remoteLabel
                          : localLabel
                        : null,
                      machine: showsEnvironments && sample.remote ? "laptop" : localMachine,
                      providers: previewProviders,
                      providerInstance: resolveThreadProviderInstance(
                        previewProviders,
                        sample.thread,
                      ),
                      searchMatch: undefined,
                      searchQuery: "",
                      titleQuery: "",
                      rowLayout,
                      selected,
                    },
                  },
                  theme,
                  m,
                )}
              </Pressable>
            );
          })}
        </ThreadRowsPreview>
      </View>
      {belowFoldReady ? (
        <>
          <ThreadRowLayoutLanes layout={layout} edit={edit} />
          <View layout={{ gap: 8 }}>
            <Text
              fontSize={13}
              fontWeight="semibold"
              color={theme.secondary}
              layout={{ paddingLeft: 16, paddingRight: 16 }}
            >
              {m(msg("Row height"))}
            </Text>
            <View layout={{ flexDirection: "row", gap: 12 }}>
              <HeightChoiceCard
                label={m(msg("Fit each thread"))}
                sameHeight={false}
                selected={!sameHeight}
                onPress={() => setSameHeight(false)}
              />
              <HeightChoiceCard
                label={m(msg("Same height"))}
                sameHeight
                selected={sameHeight}
                onPress={() => setSameHeight(true)}
              />
            </View>
          </View>
          <Fragment>
            <Button
              label={m(msg("Reset to default"))}
              tone="secondary"
              disabled={isDefault}
              onPress={() =>
                void savePreferences({
                  threadRowLayout: {},
                  threadRowLayoutSetAt: sidebarRowLayoutEditedAt(
                    readPreferences().threadRowLayoutSetAt,
                    new Date().toISOString(),
                  ),
                })
              }
            />
          </Fragment>
          <GroupedSection
            title={m(msg("Swipe actions"))}
            footer={m(msg("A full swipe runs the first button. Snooze opens a time picker."))}
          >
            {swipeRows.map(({ slot, title, choices }) => (
              <View key={slot}>
                <GroupedRow
                  title={title}
                  detail={swipeLabels[swipes[slot]]}
                  accessory={
                    <Icon name="chevron.up.chevron.down" size={12} color={theme.tertiary} />
                  }
                />
                <MenuOverlay
                  accessibilityTitle={`${title}, ${swipeLabels[swipes[slot]]}`}
                  items={choices.map((id) => ({
                    id,
                    title: swipeLabels[id],
                    group: slot,
                    on: id === swipes[slot],
                  }))}
                  onSelect={(id) =>
                    void savePreferences({
                      threadSwipes: changeThreadSwipe(readPreferences().threadSwipes, slot, id),
                    })
                  }
                />
              </View>
            ))}
            {!hasDefaultThreadSwipes(swipes) ? (
              <GroupedRow
                title={m(msg("Reset swipe actions"))}
                tint={theme.primaryText}
                onPress={() => void savePreferences({ threadSwipes: DEFAULT_THREAD_SWIPES })}
              />
            ) : null}
          </GroupedSection>
        </>
      ) : null}
    </SettingsPage>
  );
}
