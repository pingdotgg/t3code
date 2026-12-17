import { relativeTime } from "@t3tools/client-runtime/state/thread-list";
import {
  findSidebarRowToken,
  insertSidebarRowSpacer,
  mobileRowDropTarget,
  mobileRowEditorTokens,
  moveSidebarRowToken,
  moveSidebarRowTokenBefore,
  setSidebarRowTokenForm,
  SIDEBAR_ROW_ITEMS,
  sidebarRowItemForms,
  type MobileRowDropTarget,
  type MobileRowMeasurements,
  type SidebarRowItemForm,
  type SidebarRowLayout,
  type SidebarRowLine,
  type SidebarRowToken,
} from "@t3tools/client-runtime/thread-row-layout";
import { EnvironmentId, ProviderDriverKind } from "@t3tools/contracts";
import { themeColorWithAlpha } from "@t3tools/shared/mobileTheme";
import { msg } from "gt-i18n";
import { useRef, useState } from "react";
import { GestureRecognizerState, Text, View, type ViewRef } from "nitro-ui-renderer";

import { type MessageResolver, useMessages } from "../../i18n/messages.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { MenuOverlay, type MenuItem } from "../../ui/MenuButton.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { useTextRoles } from "../../ui/typography.ts";
import { impactHaptic } from "../../ui/uikit.ts";
import { renderThreadRowToken, type ThreadRowItemContent } from "../home/ThreadRowLines.tsx";

const LINES: ReadonlyArray<SidebarRowLine> = ["top", "middle", "bottom", "hidden"];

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

interface Drag {
  readonly token: SidebarRowToken;
  readonly rects: MobileRowMeasurements;
  readonly start: MobileRowMeasurements["container"];
  readonly target: MobileRowDropTarget | null;
}

export function ThreadRowLayoutLanes(props: {
  readonly layout: SidebarRowLayout;
  readonly edit: (change: (current: SidebarRowLayout) => SidebarRowLayout) => void;
}) {
  const { layout, edit } = props;
  const theme = useTheme();
  const size = useTextRoles();
  const m = useMessages();
  const lineLabels: Record<SidebarRowLine, string> = {
    top: m(msg({ context: "thread row line" })`Top`),
    middle: m(msg({ context: "thread row line" })`Middle`),
    bottom: m(msg({ context: "thread row line" })`Bottom`),
    hidden: m(msg({ context: "thread row item that is not shown" })`Hidden`),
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
          group: "",
          on: (token.form ?? forms[0]) === form,
        });
      }
    }
    const position = lineTokens.findIndex((candidate) => candidate.key === token.key);
    if (position > 0) {
      items.push({ id: "move:left", title: m(msg("Move left")), group: "", on: false });
    }
    if (position >= 0 && position < lineTokens.length - 1) {
      items.push({ id: "move:right", title: m(msg("Move right")), group: "", on: false });
    }
    for (const targetLine of ["top", "middle", "bottom"] as const) {
      if (targetLine === line) continue;
      items.push({
        id: `line:${targetLine}`,
        title: m(msg`Move to ${{ line: lineLabels[targetLine] }}`),
        group: "",
        on: false,
      });
    }
    if (token.id === "spacer") {
      items.push({
        id: "line:hidden",
        title: m(msg("Remove spacer")),
        group: "",
        destructive: true,
        on: false,
      });
    } else if (line !== "hidden" && token.id !== "title") {
      items.push({
        id: "line:hidden",
        title: m(msg({ context: "verb, hide item from thread row" })`Hide`),
        group: "",
        on: false,
      });
    }
    return items;
  };

  const handleChipAction = (token: SidebarRowToken, actionId: string) => {
    if (actionId.startsWith("form:")) {
      const form = actionId.slice(5) as SidebarRowItemForm;
      edit((current) => setSidebarRowTokenForm(current, token.key, form));
      return;
    }
    if (actionId === "move:left" || actionId === "move:right") {
      edit((current) => {
        const found = findSidebarRowToken(current, token.key);
        if (!found) return current;
        const tokens = mobileRowEditorTokens(current, found.line);
        const position = tokens.findIndex((candidate) => candidate.key === token.key);
        const destination = position + (actionId === "move:left" ? -1 : 1);
        if (!tokens[destination]) return current;
        const before = tokens.filter((candidate) => candidate.key !== token.key)[destination];
        return moveSidebarRowTokenBefore(current, token.key, {
          line: found.line,
          beforeKey: before?.key ?? null,
        });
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

  const itemLabel = (token: SidebarRowToken) =>
    m(SIDEBAR_ROW_ITEMS.find((item) => item.id === token.id)?.label ?? SIDEBAR_ROW_ITEMS[0].label);
  const sample: ThreadRowItemContent = {
    environmentId: EnvironmentId.make("thread-rows-sample"),
    title: m(msg({ context: "sample thread title" })`Add dynamic workflows to mobile`),
    project: {
      title: "t3code",
      projectIcon: { kind: "monogram", text: "T3", color: "blue" },
      workspaceRoot: null,
      faviconPath: null,
    },
    branch: "t3/mobile-workflows",
    isWorktree: true,
    issues: [{ displayKey: "#41" }, { displayKey: "#42" }],
    pr: { icon: "arrow.triangle.merge", label: "18642", color: theme.merged },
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
    timeLabel: relativeTime("2026-01-02T09:00:00Z", Date.parse("2026-01-02T12:00:00Z"), m),
  };

  const container = useRef<ViewRef>(null);
  const lanes = useRef(new Map<SidebarRowLine, ViewRef>());
  const chips = useRef(new Map<string, ViewRef>());
  const preview = useRef<ViewRef>(null);
  const active = useRef<Drag | null>(null);
  const [drag, setDrag] = useState<Drag | null>(null);

  const onDrag = (
    token: SidebarRowToken,
    state: GestureRecognizerState,
    dx: number,
    dy: number,
  ) => {
    const current = active.current;
    if (state === GestureRecognizerState.Began) {
      if (current || !container.current) return;
      const measured = new Map(
        [...chips.current].map(([key, view]) => [key, view.getFrameInWindow()]),
      );
      const start = measured.get(token.key);
      if (!start) return;
      const rects: MobileRowMeasurements = {
        container: container.current.getFrameInWindow(),
        lanes: LINES.flatMap((line) => {
          const view = lanes.current.get(line);
          return view ? [[line, view.getFrameInWindow()] as const] : [];
        }),
        chips: measured,
      };
      active.current = { token, rects, start, target: null };
      setDrag(active.current);
      impactHaptic();
      return;
    }
    if (current?.token.key !== token.key) return;
    const target = mobileRowDropTarget(layout, current.rects, token.key, dx, dy);
    if (state === GestureRecognizerState.Changed) {
      preview.current?.setTranslation(dx, dy, 0);
      if (
        target?.line !== current.target?.line ||
        target?.beforeKey !== current.target?.beforeKey
      ) {
        active.current = { ...current, target };
        setDrag(active.current);
      }
      return;
    }
    active.current = null;
    setDrag(null);
    if (state === GestureRecognizerState.Ended && target) {
      edit((latest) => moveSidebarRowTokenBefore(latest, token.key, target));
    }
  };

  const chip = (token: SidebarRowToken) => {
    const spacer = token.id === "spacer";
    return (
      <View
        layout={{
          minHeight: 30,
          minWidth: 40,
          maxWidth: "100%",
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "center",
          gap: 5,
          paddingHorizontal: 11,
          paddingVertical: 3,
          borderWidth: spacer ? 1 : 0,
        }}
        style={{
          background: spacer ? theme.groupedCard : theme.subtle,
          cornerRadius: 20,
          borderColor: theme.border,
        }}
      >
        {spacer ? (
          <>
            <Icon name="arrow.left.arrow.right" size={14} color={theme.tertiary} />
            <Text fontSize={size("footnote")} color={theme.muted}>
              {itemLabel(token)}
            </Text>
          </>
        ) : token.id === "title" ? (
          <Text
            fontSize={size("footnote")}
            fontWeight="medium"
            color={theme.foreground}
            numberOfLines={1}
            iosRenderer="core-text"
            layout={{ maxWidth: 155, flexShrink: 1 }}
          >
            {sample.title}
          </Text>
        ) : (
          <View layout={{ flexDirection: "row", maxWidth: 135, flexShrink: 1 }}>
            {renderThreadRowToken(token, sample, theme)}
          </View>
        )}
        {token.form ? <Icon name="chevron.down" size={10} color={theme.muted} /> : null}
      </View>
    );
  };

  const insertion = drag?.target?.insertion;
  return (
    <View layout={{ gap: 7 }}>
      <View
        layout={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          paddingHorizontal: 8,
        }}
      >
        <Text fontSize={size("footnote")} fontWeight="medium" color={theme.muted}>
          {m(msg({ context: "arrangement of items in a thread row" })`Layout`)}
        </Text>
        <Pressable
          onPress={() =>
            edit(
              (current) => insertSidebarRowSpacer(current, "bottom", current.bottom.length).layout,
            )
          }
          layout={{
            flexDirection: "row",
            gap: 5,
            alignItems: "center",
            minHeight: 44,
            paddingHorizontal: 8,
          }}
        >
          <Icon name="plus" size={14} color={theme.primaryText} />
          <Text fontSize={size("footnote")} fontWeight="medium" color={theme.primaryText}>
            {m(msg("Add spacer"))}
          </Text>
        </Pressable>
      </View>
      <View ref={container}>
        <GroupedSection>
          {LINES.map((line, index) => {
            const tokens = mobileRowEditorTokens(layout, line);
            return (
              <View
                key={line}
                ref={(view) => {
                  if (view) lanes.current.set(line, view);
                  else lanes.current.delete(line);
                }}
                layout={{
                  flexDirection: "row",
                  alignItems: "flex-start",
                  gap: 10,
                  paddingLeft: 16,
                  paddingRight: 14,
                  paddingVertical: 5,
                }}
                style={{
                  background:
                    drag?.target?.line === line
                      ? themeColorWithAlpha(theme.primary, 0.1)
                      : theme.screenClear,
                  opacity: line === "hidden" && drag?.token.id === "title" ? 0.5 : 1,
                }}
              >
                {index > 0 ? (
                  <View
                    layout={{ position: "absolute", left: 0, right: 0, top: 0, height: 1 }}
                    style={{ background: theme.borderSubtle }}
                  />
                ) : null}
                <Text
                  fontSize={size("footnote")}
                  color={theme.muted}
                  layout={{ width: 58, paddingTop: 13 }}
                >
                  {lineLabels[line]}
                </Text>
                <View
                  layout={{
                    flex: 1,
                    minWidth: 0,
                    flexDirection: "row",
                    flexWrap: "wrap",
                    columnGap: 6,
                  }}
                >
                  {tokens.length === 0 ? (
                    <Text
                      fontSize={size("footnote")}
                      color={theme.secondary}
                      layout={{ paddingVertical: 13 }}
                    >
                      {line === "hidden"
                        ? m(msg("Drag an item here to hide it."))
                        : m(msg({ context: "empty thread row line" })`Drag an item here.`)}
                    </Text>
                  ) : null}
                  {tokens.map((token) => (
                    <View
                      key={token.key}
                      layout={{
                        maxWidth: "100%",
                        minWidth: 44,
                        minHeight: 44,
                        justifyContent: "center",
                      }}
                      style={{ opacity: drag?.token.key === token.key ? 0.45 : 1 }}
                    >
                      <View
                        ref={(view) => {
                          if (view) chips.current.set(token.key, view);
                          else chips.current.delete(token.key);
                        }}
                      >
                        {chip(token)}
                      </View>
                      <MenuOverlay
                        accessibilityTitle={`${itemLabel(token)}, ${lineLabels[line]}`}
                        items={chipMenuItems(line, token, tokens)}
                        onSelect={(id) => handleChipAction(token, id)}
                        onDrag={(state, dx, dy) => onDrag(token, state, dx, dy)}
                      />
                    </View>
                  ))}
                </View>
              </View>
            );
          })}
        </GroupedSection>
        {insertion ? (
          <View
            isUserInteractionEnabled={false}
            layout={{ position: "absolute", width: 2, ...insertion }}
            style={{ background: theme.primary, cornerRadius: 1 }}
          />
        ) : null}
        {drag ? (
          <View
            ref={preview}
            isUserInteractionEnabled={false}
            layout={{
              position: "absolute",
              left: drag.start.x - drag.rects.container.x,
              top: drag.start.y - drag.rects.container.y,
              flexDirection: "row",
              alignItems: "center",
              gap: 8,
            }}
            style={{ scale: 1.05, rotate: -2 }}
          >
            <View
              layout={{ width: drag.start.width }}
              style={{ background: theme.groupedCard, cornerRadius: 20 }}
            >
              {chip(drag.token)}
            </View>
            <View
              layout={{ paddingHorizontal: 10, paddingVertical: 4 }}
              style={{ background: theme.foreground, cornerRadius: 18 }}
            >
              <Text
                fontSize={size("caption")}
                fontWeight="bold"
                color={theme.screen}
                numberOfLines={1}
                iosRenderer="core-text"
              >
                {itemLabel(drag.token)}
              </Text>
            </View>
          </View>
        ) : null}
      </View>
      <Text
        fontSize={size("footnote")}
        color={theme.muted}
        numberOfLines={0}
        layout={{ paddingHorizontal: 14 }}
      >
        {m(
          msg(
            "Touch and hold an item to drag it to another line, or to Hidden to hide it. Tap the title, Branch or Environment to change how it shows. A thread's status, such as Working or Done, shows in place of its time. With the time hidden, the status stays at the end of the top line.",
          ),
        )}
      </Text>
    </View>
  );
}
