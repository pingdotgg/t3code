import { useAtomValue } from "@effect/atom-react";
import {
  findSidebarRowToken,
  insertSidebarRowSpacer,
  isDefaultSidebarRowLayout,
  MOBILE_DEFAULT_STORED_LAYOUT,
  moveSidebarRowToken,
  resolveSidebarRowLayout,
  setSidebarRowLineKept,
  setSidebarRowTokenForm,
  SIDEBAR_ROW_ITEMS,
  sidebarRowItemForms,
  storedSidebarRowLayout,
  withoutSidebarRowItem,
  type SidebarRowItemForm,
  type SidebarRowLayout,
  type SidebarRowLine,
  type SidebarRowToken,
} from "@t3tools/client-runtime/thread-row-layout";
import { presentWaitingRowStatus } from "@t3tools/client-runtime/state/thread-execution";
import { EnvironmentId, ProviderDriverKind } from "@t3tools/contracts";
import { msg } from "gt-i18n";
import { Fragment } from "react";
import { Text, View } from "nitro-ui-renderer";

import { type MessageResolver, useMessages } from "../../i18n/messages.ts";
import { preferencesAtom, readPreferences, savePreferences } from "../../state/preferences.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { MenuOverlay, type MenuItem } from "../../ui/MenuButton.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { ThreadRowLines, type ThreadRowItemContent } from "../home/ThreadRowLines.tsx";
import { SettingsPage } from "./controls.tsx";

const SAMPLE_ENVIRONMENT_ID = EnvironmentId.make("thread-rows-sample");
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
  const layout = resolveSidebarRowLayout(preferences.threadRowLayout, MOBILE_DEFAULT_STORED_LAYOUT);
  const rowLayout = withoutSidebarRowItem(layout, "terminals");
  const isDefault = isDefaultSidebarRowLayout(layout, MOBILE_DEFAULT_STORED_LAYOUT);
  const sameHeight = layout.keepLines.length > 0;

  const edit = (change: (current: SidebarRowLayout) => SidebarRowLayout) => {
    const current = resolveSidebarRowLayout(
      readPreferences().threadRowLayout,
      MOBILE_DEFAULT_STORED_LAYOUT,
    );
    const next = change(current);
    void savePreferences({
      threadRowLayout: storedSidebarRowLayout(next, MOBILE_DEFAULT_STORED_LAYOUT),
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

  const fullSample: ThreadRowItemContent = {
    environmentId: SAMPLE_ENVIRONMENT_ID,
    title: m(msg({ context: "sample thread title" })`Add dynamic workflows to mobile`),
    recede: true,
    project: {
      title: "t3code",
      projectIcon: { kind: "monogram", text: "T3", color: "blue" },
      workspaceRoot: null,
      faviconPath: null,
    },
    branch: "t3/mobile-workflows",
    issues: [{ displayKey: "#41" }, { displayKey: "#42" }],
    pr: {
      icon: "arrow.triangle.merge",
      label: "#18642",
      color: theme.merged,
    },
    environmentLabel: m(msg({ context: "sample machine name" })`Studio Mac`),
    environmentMachine: "laptop",
    agents: {
      instance: {
        driverKind: ProviderDriverKind.make("codex"),
        displayName: "Codex",
        showBadge: false,
      },
      historyDrivers: [],
      iconUrl: undefined,
      nameLabel: null,
    },
    subagents: 2,
    waitingReason:
      presentWaitingRowStatus(
        [
          { taskId: "sample-1", kind: "subagent" },
          { taskId: "sample-2", kind: "subagent" },
        ],
        m,
      )?.label ?? null,
    timeLabel: "3h",
  };
  const doneSample: ThreadRowItemContent = {
    ...fullSample,
    recede: false,
    title: m(msg({ context: "sample thread title" })`Fix the flaky deploy check`),
    issues: undefined,
    pr: null,
    subagents: 0,
    waitingReason: null,
    timeLabel: "1d",
  };
  const sparseSample: ThreadRowItemContent = {
    ...fullSample,
    recede: false,
    title: m(msg({ context: "sample thread title" })`Quick question about the sidebar`),
    branch: null,
    issues: undefined,
    pr: null,
    environmentLabel: null,
    agents: null,
    subagents: 0,
    waitingReason: null,
    timeLabel: "2d",
  };

  const sampleRows = [
    {
      key: "full",
      content: fullSample,
      status: (
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
          <Icon name="circle.dashed.inset.filled" size={13} color={theme.muted} opacity={0.55} />
          <Text fontSize={13} fontWeight="bold" color={theme.muted} style={{ opacity: 0.55 }}>
            4m
          </Text>
        </View>
      ),
    },
    {
      key: "done",
      content: doneSample,
      status: (
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
          <Icon name="checkmark.circle" size={13} color={theme.done} />
          <Text fontSize={13} fontWeight="bold" color={theme.done}>
            {m(msg({ context: "thread status, turn finished" })`Done`)}
          </Text>
        </View>
      ),
    },
    { key: "sparse", content: sparseSample, status: undefined },
  ];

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
      <GroupedSection title={m(msg({ context: "sample of how thread rows look" })`Preview`)}>
        {sampleRows.map((row) => (
          <View
            key={row.key}
            layout={{
              paddingLeft: 18,
              paddingRight: 18,
              paddingTop: 10,
              paddingBottom: 10,
            }}
          >
            <ThreadRowLines content={row.content} layout={rowLayout} status={row.status} />
          </View>
        ))}
      </GroupedSection>
      <GroupedSection
        title={m(msg("Layout"))}
        footer={m(msg("Tap any item to move it between lines, reorder it, or change its style."))}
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
                  tokens.map((token) => (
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
                      >
                        {tokenShortLabel(token, m)}
                      </Text>
                      <Icon name="chevron.up.chevron.down" size={10} color={theme.tertiary} />
                      <MenuOverlay
                        items={chipMenuItems(line, token, tokens)}
                        onSelect={(id) => handleChipAction(line, token, id)}
                      />
                    </View>
                  ))
                )}
              </View>
            </View>
          );
        })}
        <Pressable
          key="add-spacer"
          onPress={() =>
            edit(
              (current) => insertSidebarRowSpacer(current, "bottom", current.bottom.length).layout,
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
          <Icon name="plus" size={14} color={theme.primary} />
          <Text fontSize={15} fontWeight="medium" color={theme.primary}>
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
          onPress={() => void savePreferences({ threadRowLayout: {} })}
        />
      </Fragment>
    </SettingsPage>
  );
}
