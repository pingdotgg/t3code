import { useAtomValue } from "@effect/atom-react";
import {
  MOBILE_DEFAULT_STORED_LAYOUT,
  SIDEBAR_ROW_ITEMS,
  findSidebarRowToken,
  hasStoredSidebarRowLayout,
  insertSidebarRowSpacer,
  isDefaultSidebarRowLayout,
  moveSidebarRowToken,
  resolvePinnedSidebarRowLayout,
  resolveSidebarRowLayout,
  setSidebarRowLineKept,
  setSidebarRowTokenForm,
  sidebarRowItemForms,
  storedPinnedSidebarRowLayout,
  storedSidebarRowLayout,
  withoutSidebarRowItem,
  type SidebarRowItemForm,
  type SidebarRowLayout,
  type SidebarRowToken,
} from "@t3tools/client-runtime/thread-row-layout";
import { EnvironmentId, ProviderDriverKind } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { useGT, useMessages } from "gt-react-native";
import { useState, type ReactNode } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { Sheet } from "../../components/ui/Sheet";
import { cn } from "../../lib/cn";
import { relativeTime } from "../../lib/time";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { presentThreadPr } from "../../state/thread-pr-presentation";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  ThreadRowLines,
  ThreadRowStatus,
  threadRowItemNode,
  threadRowStatusLabel,
  useThreadRowMetrics,
  type ThreadRowItemContent,
  type ThreadRowStatusValue,
} from "../threads/thread-list-v2-items";
import { THREAD_LIST_V2_ROW_CONTENT_CLASS_NAME } from "../threads/thread-list-v2-row-appearance";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { ThreadRowLayoutLanes } from "./ThreadRowLayoutLanes";

const SAMPLE_ENVIRONMENT_ID = EnvironmentId.make("thread-rows-sample");
const SAMPLE_NOW = Date.parse("2026-01-02T12:00:00Z");
const HOUR = 3_600_000;

/**
 * The built-in sample threads: a working one with every item, a done one, and one with only a
 * project and a title.
 */
function useSampleContent() {
  const gt = useGT();
  const m = useMessages();
  const metrics = useThreadRowMetrics();
  // The working timer counts from the real clock, so it runs while the preview is open.
  const [workingSince] = useState(() => new Date(Date.now() - 4 * 60_000).toISOString());
  const title = gt("Add dynamic workflows to mobile", { $context: "sample thread title" });
  const full: ThreadRowItemContent = {
    environmentId: SAMPLE_ENVIRONMENT_ID,
    title,
    titleClassName: "text-base font-t3-medium text-foreground",
    project: {
      title: "t3code",
      projectIcon: { kind: "monogram", text: "T3", color: "blue" },
      workspaceRoot: null,
      faviconPath: null,
    },
    branch: "t3/mobile-workflows",
    issues: [{ displayKey: "#41" }, { displayKey: "#42" }],
    pr: presentThreadPr(
      {
        number: 18642,
        title,
        url: "https://example.com/pull/18642",
        baseRef: "main",
        headRef: "t3/mobile-workflows",
        state: "merged",
      },
      null,
      m,
    ),
    environmentLabel: gt("Studio Mac", { $context: "sample machine name" }),
    environmentMachine: "laptop",
    agents: {
      instance: {
        driverKind: ProviderDriverKind.make("codex"),
        displayName: "Codex",
        showBadge: false,
      },
      iconUrl: null,
      nameLabel: null,
    },
    subagents: 2,
    timeLabel: relativeTime(new Date(SAMPLE_NOW - 3 * HOUR).toISOString(), SAMPLE_NOW, m),
    metrics,
    tone: {
      text: "text-foreground-tertiary",
      icon: "accent-foreground-tertiary",
      mutedIcon: "accent-foreground-muted",
      time: "text-foreground-tertiary",
      providerSurfaceColor: undefined,
    },
  };
  const sparse: ThreadRowItemContent = {
    ...full,
    title: gt("Quick question about the sidebar", { $context: "sample thread title" }),
    branch: null,
    issues: undefined,
    pr: null,
    environmentLabel: null,
    agents: null,
    subagents: 0,
    timeLabel: relativeTime(new Date(SAMPLE_NOW - 48 * HOUR).toISOString(), SAMPLE_NOW, m),
  };
  const done: ThreadRowItemContent = {
    ...full,
    title: gt("Fix the flaky deploy check", { $context: "sample thread title" }),
    issues: undefined,
    pr: null,
    subagents: 0,
    timeLabel: relativeTime(new Date(SAMPLE_NOW - 26 * HOUR).toISOString(), SAMPLE_NOW, m),
  };
  const statusOf = (
    status: "working" | "ready",
    timerStartedAt: string | null,
  ): ThreadRowStatusValue | null => {
    const label = threadRowStatusLabel(status, { goalActive: false, unread: true });
    return label ? { kind: "run", label, timerStartedAt } : null;
  };
  const rows = [
    { key: "full", content: full, status: statusOf("working", workingSince) },
    { key: "done", content: done, status: statusOf("ready", null) },
    { key: "sparse", content: sparse, status: null },
  ];
  return { full, rows };
}

/** A pictured choice card, used for Row height and for an item's forms. */
function PictureChoice(props: {
  readonly label: string;
  readonly picture: ReactNode;
  readonly selected: boolean;
  readonly disabled: boolean;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="radio"
      accessibilityLabel={props.label}
      accessibilityState={{ checked: props.selected, disabled: props.disabled }}
      disabled={props.disabled}
      onPress={props.onPress}
      className={cn(
        "flex-1 justify-between gap-3 rounded-[22px] border-2 bg-grouped-card p-3 active:opacity-70",
        props.selected ? "border-primary" : "border-transparent",
      )}
    >
      {props.picture}
      <View className="flex-row items-center gap-2 px-0.5">
        {props.selected ? (
          <View className="size-5 items-center justify-center rounded-full bg-primary">
            <SymbolView name="checkmark" size={12} tintColorClassName="accent-primary-foreground" />
          </View>
        ) : (
          <View className="size-5 rounded-full border-[1.5px] border-foreground-tertiary" />
        )}
        <Text
          className={cn(
            "shrink",
            props.selected
              ? "font-t3-bold text-foreground"
              : "font-t3-medium text-foreground-muted",
          )}
        >
          {props.label}
        </Text>
      </View>
    </Pressable>
  );
}

// Lines each sketched thread has: one full, one with only a title, one without a last line.
const SKETCH_ROWS = [
  { key: "full", lines: [true, true, true] },
  { key: "title-only", lines: [false, true, false] },
  { key: "no-last-line", lines: [true, true, false] },
] as const;
const SKETCH_LINES = ["project", "title", "details"] as const;
const SKETCH_LINE_WIDTHS = [40, 80, 60] as const;

function HeightSketch(props: { readonly sameHeight: boolean }) {
  // Fit each thread drops a thread's empty lines; Same height keeps them as blank space.
  return (
    <View className="gap-1 rounded-xl bg-screen p-2">
      {SKETCH_ROWS.map(({ key, lines }) => (
        <View key={key} className="gap-1 rounded-md bg-subtle px-2 py-[7px]">
          {SKETCH_LINES.map((name, line) =>
            lines[line] || props.sameHeight ? (
              <View
                key={name}
                className={cn(
                  "h-1 rounded-sm",
                  lines[line] &&
                    (line === 1 ? "bg-foreground-secondary" : "bg-foreground-tertiary"),
                )}
                style={{ width: `${SKETCH_LINE_WIDTHS[line]}%` }}
              />
            ) : null,
          )}
        </View>
      ))}
    </View>
  );
}

export function SettingsThreadRowsRouteScreen() {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const preferences = useAtomValue(mobilePreferencesAtom);
  const ready = AsyncResult.isSuccess(preferences) && !preferences.waiting;
  const save = useAtomCommand(saveMobilePreferences);
  const sample = useSampleContent();
  const [dragging, setDragging] = useState(false);
  const [formKey, setFormKey] = useState<string | null>(null);
  // Pinned threads use the normal layout until theirs is edited.
  const [target, setTarget] = useState<"normal" | "pinned">("normal");
  const saved = AsyncResult.isSuccess(preferences) ? preferences.value : null;
  const storedNormal = saved?.threadRowLayout ?? {};
  const storedPinned = saved?.pinnedThreadRowLayout ?? {};
  const pinnedFollowsNormal = !hasStoredSidebarRowLayout(storedPinned);
  const layout =
    target === "pinned"
      ? resolvePinnedSidebarRowLayout(storedPinned, storedNormal, MOBILE_DEFAULT_STORED_LAYOUT)
      : resolveSidebarRowLayout(storedNormal, MOBILE_DEFAULT_STORED_LAYOUT);
  // The thread list does not track terminals, so the preview leaves them out as the list does.
  const rowLayout = withoutSidebarRowItem(layout, "terminals");
  // Each edit reads the newest saved layout, so quick changes never undo one another.
  const edit = (change: (current: SidebarRowLayout) => SidebarRowLayout) => {
    void save({
      transform: (current) => {
        const normal = current.threadRowLayout ?? {};
        return target === "pinned"
          ? {
              pinnedThreadRowLayout: storedPinnedSidebarRowLayout(
                change(
                  resolvePinnedSidebarRowLayout(
                    current.pinnedThreadRowLayout ?? {},
                    normal,
                    MOBILE_DEFAULT_STORED_LAYOUT,
                  ),
                ),
                resolveSidebarRowLayout(normal, MOBILE_DEFAULT_STORED_LAYOUT),
              ),
            }
          : {
              threadRowLayout: storedSidebarRowLayout(
                change(resolveSidebarRowLayout(normal, MOBILE_DEFAULT_STORED_LAYOUT)),
                MOBILE_DEFAULT_STORED_LAYOUT,
              ),
            };
      },
    });
  };
  const canReset =
    target === "pinned"
      ? !pinnedFollowsNormal
      : !isDefaultSidebarRowLayout(layout, MOBILE_DEFAULT_STORED_LAYOUT);
  const sameHeight = layout.keepLines.length > 0;
  const formItem = formKey ? findSidebarRowToken(layout, formKey) : null;
  const formToken = formItem?.token;
  const setSameHeight = (value: boolean) =>
    edit((current) =>
      setSidebarRowLineKept(setSidebarRowLineKept(current, "middle", value), "bottom", value),
    );

  return (
    <SettingsScreen title={gt("Thread rows")}>
      <ScreenScrollView
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: insets.bottom + 24 }}
        scrollEnabled={!dragging}
      >
        <View className="gap-2">
          <SegmentedControl
            options={[
              {
                value: "normal",
                label: gt("Threads", {
                  $context: "the thread row layout for threads that are not pinned",
                }),
              },
              {
                value: "pinned",
                label: gt("Pinned threads", {
                  $context: "the thread row layout for pinned threads",
                }),
              },
            ]}
            selected={target}
            onSelect={(next) => {
              setFormKey(null);
              setTarget(next);
            }}
            role="tab"
          />
          {target === "pinned" ? (
            <Text textRole="footnote" className="px-2 text-foreground-muted">
              {pinnedFollowsNormal
                ? gt("Pinned threads look like other threads until you change this layout.")
                : gt("Pinned threads have their own layout. Reset to match other threads again.")}
            </Text>
          ) : null}
        </View>
        <SettingsSection
          title={gt("Preview", { $context: "sample of how thread rows look" })}
          trailing={
            <Text textRole="footnote" className="px-2 text-foreground-tertiary">
              {gt("Sample threads")}
            </Text>
          }
        >
          <View pointerEvents="none">
            {sample.rows.map(({ key, content, status }, index) => (
              <View
                key={key}
                className={cn(
                  THREAD_LIST_V2_ROW_CONTENT_CLASS_NAME,
                  index > 0 && "border-t border-border-subtle",
                )}
              >
                <ThreadRowLines
                  content={content}
                  layout={rowLayout}
                  status={
                    status ? (
                      <ThreadRowStatus
                        environmentId={content.environmentId}
                        selected={false}
                        value={status}
                      />
                    ) : undefined
                  }
                />
              </View>
            ))}
          </View>
        </SettingsSection>
        <SettingsSection
          title={gt("Layout", { $context: "arrangement of items in a thread row" })}
          trailing={
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt("Add spacer")}
              disabled={!ready}
              onPress={() =>
                edit(
                  (current) =>
                    insertSidebarRowSpacer(current, "bottom", Number.POSITIVE_INFINITY).layout,
                )
              }
              className="-my-4 flex-row items-center gap-1 px-2 py-4 active:opacity-60"
              style={{ opacity: ready ? 1 : 0.4 }}
            >
              <SymbolView name="plus" size={14} tintColorClassName="accent-primary-text" />
              <Text className="font-t3-medium text-primary-text">
                {gt("Spacer", { $context: "flexible empty space in a layout" })}
              </Text>
            </Pressable>
          }
          footer={gt(
            "Touch and hold an item to drag it to another line, or to Hidden to hide it. Tap the title, Branch or Environment to change how it shows.",
          )}
        >
          <ThreadRowLayoutLanes
            key={target}
            layout={layout}
            disabled={!ready}
            edit={edit}
            sample={sample.full}
            onDragActiveChange={setDragging}
            onChooseForm={(token) => setFormKey(token.key)}
          />
        </SettingsSection>
        <View className="gap-2">
          <Text textRole="footnote" className="px-2 font-t3-medium text-foreground-muted">
            {gt("Row height")}
          </Text>
          <View className="flex-row gap-2.5">
            <PictureChoice
              label={gt("Fit each thread")}
              picture={<HeightSketch sameHeight={false} />}
              selected={!sameHeight}
              disabled={!ready}
              onPress={() => setSameHeight(false)}
            />
            <PictureChoice
              label={gt("Same height", { $context: "every thread row has the same height" })}
              picture={<HeightSketch sameHeight />}
              selected={sameHeight}
              disabled={!ready}
              onPress={() => setSameHeight(true)}
            />
          </View>
        </View>
        <View className="rounded-full bg-grouped-card">
          <Button
            label={
              target === "pinned" ? gt("Reset to match other threads") : gt("Reset to default")
            }
            tone="text"
            fullWidth
            disabled={!ready || !canReset}
            onPress={() => {
              void save(
                target === "pinned" ? { pinnedThreadRowLayout: {} } : { threadRowLayout: {} },
              );
            }}
          />
        </View>
      </ScreenScrollView>
      {formToken?.form ? (
        <ItemFormSheet
          token={formToken}
          form={formToken.form}
          content={sample.full}
          disabled={!ready}
          onChoose={(form) =>
            edit((current) => setSidebarRowTokenForm(current, formToken.key, form))
          }
          onHide={
            // Every row needs its title, so it cannot be hidden.
            formItem?.line === "hidden" || formToken.id === "title"
              ? null
              : () => {
                  edit((current) =>
                    moveSidebarRowToken(current, formToken.key, "hidden", Number.POSITIVE_INFINITY),
                  );
                  setFormKey(null);
                }
          }
          onClose={() => setFormKey(null)}
        />
      ) : null}
    </SettingsScreen>
  );
}

// Icon only comes first, as it is the reason to open the sheet.
const FORM_ORDER: ReadonlyArray<SidebarRowItemForm> = ["compact", "wide", "truncate", "wrap"];

/** Icon only keeps a name, such as a computer's, off the thread list; Title can wrap or not. */
function ItemFormSheet(props: {
  readonly token: SidebarRowToken;
  readonly form: SidebarRowItemForm;
  readonly content: ThreadRowItemContent;
  readonly disabled: boolean;
  readonly onChoose: (form: SidebarRowItemForm) => void;
  /** Null when the item is already hidden. */
  readonly onHide: (() => void) | null;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const forms = FORM_ORDER.filter((form) => sidebarRowItemForms(props.token.id).includes(form));
  const formLabel = (form: SidebarRowItemForm) => {
    switch (form) {
      case "compact":
        return gt("Icon only");
      case "wide":
        return gt("Icon and name");
      case "truncate":
        return gt("One line", { $context: "thread title stays on one line" });
      case "wrap":
        return gt("Wrap to two lines", { $context: "thread title may wrap" });
    }
  };
  const name = m(
    SIDEBAR_ROW_ITEMS.find((item) => item.id === props.token.id)?.label ??
      SIDEBAR_ROW_ITEMS[0].label,
  );
  return (
    <Sheet title={gt("Show {item} as", { item: name })} onClose={props.onClose}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="gap-4 px-5 pt-2 pb-8"
      >
        <View className="flex-row gap-2.5">
          {forms.map((form) => (
            <PictureChoice
              key={form}
              label={formLabel(form)}
              picture={
                <View className="h-16 items-center justify-center overflow-hidden rounded-xl bg-screen px-3">
                  <View
                    className={cn(
                      "max-w-full flex-row items-center",
                      props.token.id === "title" && "w-full",
                    )}
                  >
                    {props.token.id === "title" ? (
                      <View className="flex-1">
                        {threadRowItemNode({ ...props.token, form }, props.content)}
                      </View>
                    ) : (
                      threadRowItemNode({ ...props.token, form }, props.content)
                    )}
                  </View>
                </View>
              }
              selected={props.form === form}
              disabled={props.disabled}
              onPress={() => props.onChoose(form)}
            />
          ))}
        </View>
        {props.onHide ? (
          <View className="rounded-full bg-grouped-card">
            <Button
              label={gt("Hide {item}", { item: name })}
              tone="text"
              fullWidth
              disabled={props.disabled}
              onPress={props.onHide}
            />
          </View>
        ) : null}
      </ScrollView>
    </Sheet>
  );
}
