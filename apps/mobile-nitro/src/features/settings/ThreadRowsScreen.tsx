import { useAtomValue } from "@effect/atom-react";
import { formatCompactRelativeTime } from "@t3tools/client-runtime/relative-time";
import {
  changeThreadSwipe,
  hasDefaultThreadSwipes,
  DEFAULT_THREAD_SWIPES,
  resolveProjectFolderDot,
  THREAD_SWIPE_ACTIONS,
} from "@t3tools/client-runtime/state/thread-list";
import type { ThreadListProvider } from "@t3tools/client-runtime/state/thread-list-environments";
import { resolveThreadProviderInstance } from "@t3tools/client-runtime/state/thread-provider-instance";
import { resolveThreadActivityTimestamp } from "@t3tools/client-runtime/state/thread-sort";
import {
  findSidebarRowToken,
  folderMultilineRowLayout,
  insertSidebarRowSpacer,
  isDefaultSidebarRowLayout,
  MOBILE_DEFAULT_STORED_LAYOUT,
  moveSidebarRowToken,
  resolveSidebarRowLayout,
  setSidebarRowLineKept,
  setSidebarRowTokenForm,
  SIDEBAR_ROW_ITEMS,
  sidebarRowItemForms,
  sidebarRowLayoutEditedAt,
  storedSidebarRowLayout,
  withoutSidebarRowItem,
  type SidebarRowItemForm,
  type SidebarRowLayout,
  type SidebarRowLine,
  type SidebarRowToken,
} from "@t3tools/client-runtime/thread-row-layout";
import {
  previewThreads,
  seededPreviewRandom,
  type PreviewThread,
} from "@t3tools/client-runtime/thread-row-preview-threads";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { msg } from "gt-i18n";
import { Fragment, useEffect, useMemo, useState } from "react";
import { Platform } from "nitro-ui-core";
import { Text, View } from "nitro-ui-renderer";

import { type MessageResolver, useMessages } from "../../i18n/messages.ts";
import { preferencesAtom, readPreferences, savePreferences } from "../../state/preferences.ts";
import { threadListEnvironmentsAtom, workspaceConnections } from "../../state/threadList.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { MenuOverlay, type MenuItem } from "../../ui/MenuButton.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ProjectFavicon } from "../../ui/ProjectFavicon.tsx";
import { type Theme, useTheme } from "../../ui/theme.ts";
import { folderDotStyles } from "../home/ThreadListParts.tsx";
import { SingleLineFolderPreviewRow, threadCardLines } from "../home/ThreadListRow.tsx";
import { SettingsPage, ToggleRow } from "./controls.tsx";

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
const LINES: ReadonlyArray<SidebarRowLine> = ["top", "middle", "bottom", "hidden"];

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

function formLabel(form: SidebarRowItemForm, m: MessageResolver): string {
  switch (form) {
    case "truncate":
      return m(msg("One line"));
    case "wrap":
      return m(msg("Wrap to two lines"));
    case "wide":
      return m(msg("Icon and name"));
    case "compact":
      return m(msg("Icon only"));
  }
}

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

const PREVIEW_PILL_ROW_LAYOUT = { flexDirection: "row" as const, gap: 8 } as const;
const PREVIEW_PILL_LAYOUT = {
  flex: 1,
  alignItems: "center" as const,
  justifyContent: "center" as const,
  minHeight: Platform.OS === "android" ? 48 : 44,
  paddingLeft: 12,
  paddingRight: 12,
  paddingTop: 6,
  paddingBottom: 6,
  borderWidth: 1,
} as const;

const FOLDER_MULTILINE_PREVIEW_LAYOUT = {
  minHeight: Platform.OS === "android" ? 48 : 44,
  justifyContent: "center" as const,
  paddingLeft: 48,
  paddingRight: 20,
  paddingTop: 6,
  paddingBottom: 6,
} as const;
const CARD_PREVIEW_LAYOUT = {
  paddingLeft: 18,
  paddingRight: 18,
  paddingTop: 10,
  paddingBottom: 10,
} as const;
const PREVIEW_FOLDER_DOT_LAYOUT = { width: 6, height: 6 } as const;

function buildPreviewStyles(theme: Theme) {
  return {
    pillActive: {
      background: theme.groupedCard,
      cornerRadius: 16,
      borderColor: theme.primary,
    },
    pillInactive: {
      background: theme.groupedCard,
      cornerRadius: 16,
      borderColor: theme.screenClear,
    },
    rowSelected: { background: theme.splitSelection },
    rowDefault: { background: theme.groupedCard },
  };
}

const previewStylesCache = new WeakMap<Theme, ReturnType<typeof buildPreviewStyles>>();

function previewStyles(theme: Theme) {
  let styles = previewStylesCache.get(theme);
  if (styles === undefined) {
    styles = buildPreviewStyles(theme);
    previewStylesCache.set(theme, styles);
  }
  return styles;
}

function PreviewTogglePills<Value extends string | boolean>(props: {
  readonly options: ReadonlyArray<{ readonly value: Value; readonly label: string }>;
  readonly value: Value;
  readonly onChange: (value: Value) => void;
}) {
  const m = useMessages();
  const theme = useTheme();
  const styles = previewStyles(theme);
  const selectedWord = m(msg("Selected"));
  return (
    <View layout={PREVIEW_PILL_ROW_LAYOUT}>
      {props.options.map((option) => {
        const active = props.value === option.value;
        return (
          <Pressable
            key={String(option.value)}
            onPress={() => props.onChange(option.value)}
            accessibilityTitle={active ? `${option.label}, ${selectedWord}` : option.label}
            layout={PREVIEW_PILL_LAYOUT}
            style={active ? styles.pillActive : styles.pillInactive}
          >
            <Text
              fontSize={13}
              fontWeight={active ? "bold" : "medium"}
              color={active ? theme.foreground : theme.muted}
              numberOfLines={2}
              textAlign="center"
            >
              {option.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

function tokenShortLabel(token: SidebarRowToken, m: MessageResolver): string {
  const entry = SIDEBAR_ROW_ITEMS.find((item) => item.id === token.id);
  const base = m(entry?.label ?? SIDEBAR_ROW_ITEMS[0].label);
  if (token.form === "compact") return `${base} (${m(msg("Icon"))})`;
  if (token.form === "truncate") return `${base} (1L)`;
  return base;
}

export function ThreadRowsScreen() {
  const m = useMessages();
  const theme = useTheme();
  const preferences = useAtomValue(preferencesAtom);
  const boringSidebarEnabled = preferences.boringSidebarEnabled;
  const boringSidebarMultilineRows = preferences.boringSidebarMultilineRows;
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
  const layout = useMemo(
    () => resolveSidebarRowLayout(preferences.threadRowLayout, MOBILE_DEFAULT_STORED_LAYOUT),
    [preferences.threadRowLayout],
  );
  const rowLayout = useMemo(() => withoutSidebarRowItem(layout, "terminals"), [layout]);
  const folderRowLayout = useMemo(() => folderMultilineRowLayout(rowLayout), [rowLayout]);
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

  const lineLabels: Record<SidebarRowLine, string> = {
    top: m(msg({ context: "thread row line" })`Top`),
    middle: m(msg({ context: "thread row line" })`Middle`),
    bottom: m(msg({ context: "thread row line" })`Bottom`),
    hidden: m(msg({ context: "thread row item that is not shown" })`Hidden`),
  };

  // The shared sample threads cover every status; Randomize draws a mix the layout was not tuned for.
  const environments = useAtomValue(workspaceConnections.environmentsAtom);
  const listEnvironments = useAtomValue(threadListEnvironmentsAtom);
  const [several, setSeveral] = useState<boolean | null>(null);
  const [previewModeChoice, setPreviewModeChoice] = useState<"folders" | "cards" | null>(null);
  const [folderCollapsed, setFolderCollapsed] = useState(false);
  const [seed, setSeed] = useState<number | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [previewNow] = useState(() => Date.now());
  const previewMode = boringSidebarEnabled ? (previewModeChoice ?? "folders") : "cards";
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
  const sampleFolderProject = samples[0]?.project;
  const folderSamples = useMemo(() => {
    if (sampleFolderProject === undefined) return samples;
    const projectSamples = samples.filter(
      (sample) => sample.project.title === sampleFolderProject.title,
    );
    return projectSamples.length > 0 ? projectSamples : samples;
  }, [sampleFolderProject, samples]);
  const sampleTimeLabels = useMemo(() => {
    const labels = new Map<string, string>();
    for (const sample of samples) {
      labels.set(
        sample.thread.id,
        formatCompactRelativeTime(
          resolveThreadActivityTimestamp(sample.thread) ?? sample.thread.createdAt,
          m,
          previewNow,
        ),
      );
    }
    return labels;
  }, [samples, m, previewNow]);
  const folderProject = folderSamples[0]?.project ?? sampleFolderProject;
  const previewingFolders = previewMode === "folders" && folderProject !== undefined;
  const folderDot = useMemo(
    () => resolveProjectFolderDot(folderSamples.map((sample) => sample.thread)),
    [folderSamples],
  );
  const styles = previewStyles(theme);
  const randomizeLabel = m(msg({ context: "make a new random set of sample threads" })`Randomize`);
  const previewModeOptions = [
    { value: "folders" as const, label: m(msg("Project folders")) },
    { value: "cards" as const, label: m(msg("Thread cards")) },
  ];
  const environmentOptions = [
    { value: false, label: m(msg("One environment")) },
    { value: true, label: m(msg("Multiple environments")) },
  ];

  const renderPreviewCard = (sample: PreviewThread, kind: "folder" | "card") => {
    const selected = sample.thread.id === selectedId;
    return (
      <Pressable
        key={sample.thread.id}
        onPress={() => setSelectedId(selected ? null : sample.thread.id)}
        layout={kind === "folder" ? FOLDER_MULTILINE_PREVIEW_LAYOUT : CARD_PREVIEW_LAYOUT}
        style={selected ? styles.rowSelected : styles.rowDefault}
      >
        {threadCardLines(
          {
            thread: sample.thread,
            wokeAt: sample.wokeAt,
            pinned: sample.pinned,
            hasQueuedMessages: false,
            timeLabel: sampleTimeLabels.get(sample.thread.id) ?? "",
            context: {
              project: sample.project,
              projectDisplayName: sample.project.title,
              projectIconFallbacks: undefined,
              environmentLabel: showsEnvironments
                ? sample.remote
                  ? remoteLabel
                  : localLabel
                : null,
              machine: showsEnvironments && sample.remote ? "laptop" : localMachine,
              providers: previewProviders,
              providerInstance: resolveThreadProviderInstance(previewProviders, sample.thread),
              searchMatch: undefined,
              searchQuery: "",
              titleQuery: "",
              rowLayout: kind === "folder" ? folderRowLayout : rowLayout,
              selected,
            },
          },
          theme,
          m,
        )}
      </Pressable>
    );
  };

  const chipMenuItems = (
    line: SidebarRowLine,
    token: SidebarRowToken,
    lineTokens: ReadonlyArray<SidebarRowToken>,
  ): MenuItem[] => {
    const items: MenuItem[] = [];
    const forms = sidebarRowItemForms(token.id);
    if (forms.length > 1) {
      for (const form of forms) {
        items.push({
          id: `form:${form}`,
          title: formLabel(form, m),
          group: "form",
          on: (token.form ?? forms[0]) === form,
        });
      }
    }
    const position = lineTokens.findIndex((candidate) => candidate.key === token.key);
    if (position > 0) {
      items.push({ id: "move:left", title: m(msg("Move left")), group: "order", on: false });
    }
    if (position >= 0 && position < lineTokens.length - 1) {
      items.push({ id: "move:right", title: m(msg("Move right")), group: "order", on: false });
    }
    for (const targetLine of ["top", "middle", "bottom"] as const) {
      if (targetLine === line) continue;
      items.push({
        id: `line:${targetLine}`,
        title: m(msg`Move to ${{ line: lineLabels[targetLine] }}`),
        group: "lines",
        on: false,
      });
    }
    if (token.id === "spacer") {
      items.push({
        id: "line:hidden",
        title: m(msg("Remove spacer")),
        group: "remove",
        destructive: true,
        on: false,
      });
    } else if (line !== "hidden" && token.id !== "title") {
      items.push({
        id: "line:hidden",
        title: m(msg({ context: "verb, hide item from thread row" })`Hide`),
        group: "remove",
        on: false,
      });
    }
    return items;
  };

  const handleChipAction = (line: SidebarRowLine, token: SidebarRowToken, actionId: string) => {
    if (actionId.startsWith("form:")) {
      const form = actionId.slice(5) as SidebarRowItemForm;
      edit((current) => setSidebarRowTokenForm(current, token.key, form));
      return;
    }
    if (actionId === "move:left" || actionId === "move:right") {
      edit((current) => {
        const found = findSidebarRowToken(current, token.key);
        if (!found) return current;
        const delta = actionId === "move:left" ? -1 : 1;
        return moveSidebarRowToken(current, token.key, found.line, found.index + delta);
      });
      return;
    }
    if (actionId.startsWith("line:")) {
      const targetLine = actionId.slice(5) as SidebarRowLine;
      edit((current) =>
        moveSidebarRowToken(current, token.key, targetLine, current[targetLine].length),
      );
    }
  };

  return (
    <SettingsPage>
      <View layout={{ gap: 12 }}>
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
              layout={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "center",
                gap: 4,
                minHeight: Platform.OS === "android" ? 48 : 44,
                padding: 8,
              }}
            >
              <Icon name="arrow.clockwise" size={13} color={theme.primaryText} />
              <Text fontSize={14} fontWeight="medium" color={theme.primaryText}>
                {randomizeLabel}
              </Text>
            </Pressable>
          </View>
          {boringSidebarEnabled ? (
            <PreviewTogglePills
              options={previewModeOptions}
              value={previewMode}
              onChange={setPreviewModeChoice}
            />
          ) : null}
          {!previewingFolders || boringSidebarMultilineRows ? (
            <PreviewTogglePills
              options={environmentOptions}
              value={showsEnvironments}
              onChange={setSeveral}
            />
          ) : null}
          <GroupedSection>
            {previewingFolders ? (
              <>
                <Pressable
                  key="folder-header"
                  onPress={() => setFolderCollapsed((collapsed) => !collapsed)}
                  accessibilityTitle={
                    folderCollapsed
                      ? m(msg`${{ title: folderProject.title }}, collapsed`)
                      : m(msg`${{ title: folderProject.title }}, expanded`)
                  }
                  layout={{
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 8,
                    minHeight: Platform.OS === "android" ? 48 : 44,
                    paddingLeft: 18,
                    paddingRight: 16,
                    paddingTop: 4,
                    paddingBottom: 4,
                  }}
                >
                  <ProjectFavicon
                    environmentId={SAMPLE_ENVIRONMENT_ID}
                    projectTitle={folderProject.title}
                    workspaceRoot={folderProject.workspaceRoot}
                    faviconPath={folderProject.faviconPath}
                    projectIcon={folderProject.projectIcon}
                    size={20}
                  />
                  <Text
                    fontSize={16}
                    fontWeight="medium"
                    color={theme.foreground}
                    numberOfLines={1}
                    iosRenderer="label"
                    layout={{ flex: 1 }}
                  >
                    {folderProject.title}
                  </Text>
                  {folderCollapsed && folderDot !== null ? (
                    <View
                      layout={PREVIEW_FOLDER_DOT_LAYOUT}
                      style={folderDotStyles(theme)[folderDot]}
                    />
                  ) : null}
                  {folderCollapsed ? (
                    <Text fontSize={12} color={theme.muted}>
                      {String(folderSamples.length)}
                    </Text>
                  ) : null}
                  <Icon
                    name={folderCollapsed ? "chevron.right" : "chevron.down"}
                    size={12}
                    color={theme.muted}
                  />
                </Pressable>
                {folderCollapsed
                  ? null
                  : folderSamples.map((sample) => {
                      if (!boringSidebarMultilineRows) {
                        const selected = sample.thread.id === selectedId;
                        return (
                          <SingleLineFolderPreviewRow
                            key={sample.thread.id}
                            thread={sample.thread}
                            wokeAt={sample.wokeAt}
                            timeLabel={sampleTimeLabels.get(sample.thread.id) ?? ""}
                            rowLayout={rowLayout}
                            selected={selected}
                            onPress={() => setSelectedId(selected ? null : sample.thread.id)}
                          />
                        );
                      }
                      return renderPreviewCard(sample, "folder");
                    })}
              </>
            ) : (
              samples.map((sample) => renderPreviewCard(sample, "card"))
            )}
          </GroupedSection>
        </View>
        {boringSidebarEnabled ? (
          <GroupedSection>
            <ToggleRow
              icon="list.bullet.indent"
              title={m(msg("Two-line folder rows"))}
              description={m(
                msg(
                  "Show folder threads on two lines: the title, then the items you place in Thread rows.",
                ),
              )}
              value={boringSidebarMultilineRows}
              onChange={(value) => {
                if (previewModeChoice === "cards") setPreviewModeChoice("folders");
                setFolderCollapsed(false);
                void savePreferences({ boringSidebarMultilineRows: value });
              }}
            />
          </GroupedSection>
        ) : null}
      </View>
      {belowFoldReady ? (
        <>
          <GroupedSection
            title={m(msg("Layout"))}
            footer={m(
              msg("Tap any item to move it between lines, reorder it, or change its style."),
            )}
          >
            {LINES.map((line) => {
              const tokens = rowLayout[line];
              return (
                <View
                  key={line}
                  layout={{
                    flexDirection: "row",
                    alignItems: "flex-start",
                    gap: 10,
                    paddingLeft: 16,
                    paddingRight: 14,
                    paddingTop: 12,
                    paddingBottom: 12,
                  }}
                >
                  <Text
                    fontSize={13}
                    fontWeight="medium"
                    color={theme.secondary}
                    layout={{ width: 56, paddingTop: 6 }}
                  >
                    {lineLabels[line]}
                  </Text>
                  <View
                    layout={{
                      flex: 1,
                      flexDirection: "row",
                      flexWrap: "wrap",
                      gap: 6,
                    }}
                  >
                    {tokens.length === 0 ? (
                      <Text fontSize={13} color={theme.tertiary} layout={{ paddingTop: 6 }}>
                        {line === "hidden"
                          ? m(msg("No hidden items"))
                          : m(msg({ context: "empty thread row line" })`Empty`)}
                      </Text>
                    ) : (
                      tokens.map((token) => {
                        const chipLabel = tokenShortLabel(token, m);
                        return (
                          <View
                            key={token.key}
                            layout={{
                              flexDirection: "row",
                              alignItems: "center",
                              gap: 4,
                              paddingLeft: 10,
                              paddingRight: 8,
                              paddingTop: 5,
                              paddingBottom: 5,
                              borderWidth: 1,
                            }}
                            style={{
                              background: line === "hidden" ? theme.screen : theme.subtle,
                              cornerRadius: 10,
                              borderColor: theme.borderSubtle,
                            }}
                          >
                            <Text
                              fontSize={13}
                              fontWeight="medium"
                              color={line === "hidden" ? theme.secondary : theme.foreground}
                              numberOfLines={1}
                              iosRenderer="core-text"
                            >
                              {chipLabel}
                            </Text>
                            <Icon name="chevron.up.chevron.down" size={10} color={theme.tertiary} />
                            <MenuOverlay
                              accessibilityTitle={`${lineLabels[line]}: ${chipLabel}`}
                              items={chipMenuItems(line, token, tokens)}
                              onSelect={(id) => handleChipAction(line, token, id)}
                            />
                          </View>
                        );
                      })
                    )}
                  </View>
                </View>
              );
            })}
            <Pressable
              key="add-spacer"
              onPress={() =>
                edit(
                  (current) =>
                    insertSidebarRowSpacer(current, "bottom", current.bottom.length).layout,
                )
              }
              layout={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "center",
                gap: 6,
                minHeight: 46,
                paddingLeft: 18,
                paddingRight: 18,
              }}
            >
              <Icon name="plus" size={14} color={theme.primaryText} />
              <Text fontSize={15} fontWeight="medium" color={theme.primaryText}>
                {m(msg("Add spacer"))}
              </Text>
            </Pressable>
          </GroupedSection>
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
