import { useAtomSet, useAtomValue } from "@effect/atom-react";
import {
  progressLanes,
  progressOverview,
  progressRow,
  progressStrip,
  transferDisplay,
  transferPreferencesAtom,
} from "@t3tools/client-runtime/progress-reporter";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProgressLaneSnapshot, ProgressTaskSnapshot } from "@t3tools/contracts/progress";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg, part, plural } from "gt-i18n";
import {
  AnimationCurve,
  ScrollView,
  ScrollViewContent,
  Text,
  View,
  type ViewRef,
} from "nitro-ui-renderer";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";

import monoFont from "../../assets/fonts/MesloLGS-NF-Regular.ttf";
import { useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { reducesMotion } from "../../ui/uikit.ts";
import { Switch } from "../../ui/Switch.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme, type Theme } from "../../ui/theme.ts";

function progressColor(theme: Theme, state: ProgressLaneSnapshot["state"]) {
  return {
    error: theme.danger,
    completed: theme.done,
    paused: theme.warning,
    normal: theme.working,
    indeterminate: theme.muted,
  }[state];
}

function DismissProgress({ onPress }: { onPress: () => void }) {
  const theme = useTheme();
  const m = useMessages();
  return (
    <Pressable
      accessibilityTitle={m(msg("Dismiss progress"))}
      onPress={onPress}
      layout={{ width: 36, height: 36, alignItems: "center", justifyContent: "center" }}
    >
      <Icon name="xmark" size={12} color={theme.muted} />
    </Pressable>
  );
}

function TransferDisplay({ task }: { task: ProgressTaskSnapshot }) {
  const theme = useTheme();
  const options = transferDisplay(task, useMessages());
  const setPreferences = useAtomSet(transferPreferencesAtom);
  const [open, setOpen] = useState(false);
  if (!options) return null;
  return (
    <View>
      <Pressable
        accessibilityTitle={options.title}
        onPress={() => setOpen(!open)}
        layout={{ minHeight: 36, flexDirection: "row", alignItems: "center", gap: 8 }}
      >
        <Icon name="slider.horizontal.3" size={14} color={theme.muted} />
        <Text layout={{ flex: 1 }} fontSize={12} color={theme.secondary}>
          {options.title}
        </Text>
        <Icon name={open ? "chevron.up" : "chevron.down"} size={12} color={theme.muted} />
      </Pressable>
      {open && (
        <>
          {options.settings.map(({ key, label, checked }) => (
            <View
              key={key}
              layout={{ minHeight: 40, flexDirection: "row", alignItems: "center", gap: 8 }}
            >
              <Text layout={{ flex: 1 }} fontSize={13} color={theme.foreground}>
                {label}
              </Text>
              <Switch
                accessibilityTitle={label}
                value={checked}
                onChange={(value) => setPreferences((prev) => ({ ...prev, [key]: value }))}
              />
            </View>
          ))}
          <Pressable
            accessibilityTitle={options.reset}
            onPress={() => setPreferences({})}
            layout={{ minHeight: 36, justifyContent: "center" }}
          >
            <Text fontSize={12} color={theme.secondary}>
              {options.reset}
            </Text>
          </Pressable>
        </>
      )}
    </View>
  );
}

function ProgressRow({
  row,
  lane,
  action,
}: {
  row: ProgressLaneSnapshot;
  lane?: boolean;
  action?: ReactNode;
}) {
  const display = progressRow(row, useMessages());
  const theme = useTheme();
  const color = progressColor(theme, row.state);
  const completed = lane && row.state === "completed";
  const metrics = [display.rate, ...display.resources].filter(Boolean).join(" · ");
  const stats = [display.status, display.percent].filter(Boolean).join(" · ");
  if (completed) {
    return (
      <View layout={{ flexDirection: "row", alignItems: "flex-start", gap: 6, paddingVertical: 4 }}>
        <Icon name="checkmark" size={13} color={theme.done} />
        <View layout={{ flex: 1, minWidth: 0 }}>
          <Text fontSize={12} color={theme.secondary}>
            {display.label}
          </Text>
          {!!display.detail && (
            <Text fontSize={11} color={theme.muted}>
              {display.detail}
            </Text>
          )}
          {!!metrics && (
            <Text fontSize={11} color={theme.muted}>
              {metrics}
            </Text>
          )}
        </View>
      </View>
    );
  }
  return (
    <View layout={{ gap: 5 }}>
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        <View layout={{ width: 6, height: 6 }} style={{ background: color, cornerRadius: 3 }} />
        <Text
          layout={{ flex: 1, minWidth: 0 }}
          numberOfLines={2}
          fontSize={lane ? 13 : 14}
          fontWeight="medium"
          color={theme.foreground}
        >
          {display.label}
        </Text>
        {lane && !!stats && (
          <Text font={monoFont} fontSize={11} color={theme.foreground}>
            {stats}
          </Text>
        )}
        {action}
      </View>
      <View
        layout={{ height: lane ? 2.5 : 4, overflow: "hidden" }}
        style={{ background: theme.subtleStrong, cornerRadius: 2 }}
      >
        <View
          layout={{ height: "100%", width: display.width }}
          style={{ background: color, cornerRadius: 2 }}
        />
      </View>
      {(!!display.detail || (!lane && !!stats)) && (
        <View layout={{ flexDirection: "row", alignItems: "flex-start", gap: 8 }}>
          <Text
            layout={{ flex: 1, minWidth: 0 }}
            fontSize={12}
            color={theme.secondary}
            numberOfLines={2}
          >
            {display.detail}
          </Text>
          {!lane && !!stats && (
            <Text font={monoFont} fontSize={12} color={theme.foreground}>
              {stats}
            </Text>
          )}
        </View>
      )}
      {!!metrics && (
        <Text fontSize={11} color={theme.muted} numberOfLines={0}>
          {metrics}
        </Text>
      )}
    </View>
  );
}

function BuildBranch({ last, children }: { last: boolean; children: ReactNode }) {
  const theme = useTheme();
  return (
    <View layout={{ paddingLeft: 18, paddingTop: 6 }}>
      {!last && (
        <View
          layout={{ position: "absolute", top: 0, bottom: 0, left: 3, width: 1 }}
          style={{ background: theme.workingHalo }}
        />
      )}
      <View
        layout={{
          position: "absolute",
          left: 3,
          top: last ? 0 : 15,
          width: 15,
          height: last ? 23 : 8,
          overflow: "hidden",
        }}
      >
        <View
          layout={{
            position: "absolute",
            left: 0,
            bottom: 0,
            right: -10,
            top: -10,
            borderWidth: 1,
          }}
          style={{ borderColor: theme.workingHalo, cornerRadius: 7 }}
        />
      </View>
      {children}
    </View>
  );
}

function useBuildExpansion(initial: boolean) {
  const [choice, setState] = useState<"open" | "closing" | "closed">();
  const state = choice ?? (initial ? "open" : "closed");
  const ref = useRef<ViewRef | null>(null);
  // Nitro animates the mounted native view. Keep it attached through the short exit.
  useLayoutEffect(() => {
    if (state === "closed") return;
    const view = ref.current;
    const opening = state === "open";
    if (!view || reducesMotion()) return;
    if (opening) {
      view.opacity = 0;
      view.setTranslation(0, -5, 0);
    }
    const animator = view.animate(opening ? 0.18 : 0.12, AnimationCurve.EaseOut, () => {
      view.opacity = opening ? 1 : 0;
      view.setTranslation(0, opening ? 0 : -5, 0);
    });
    animator.startAnimation();
    const timer = opening ? undefined : setTimeout(() => setState("closed"), 120);
    return () => {
      clearTimeout(timer);
      animator.stopAnimation(true);
    };
  }, [state]);
  return {
    ref,
    expanded: state === "open",
    visible: state !== "closed",
    toggle: () => setState(state === "open" ? (reducesMotion() ? "closed" : "closing") : "open"),
  };
}

export function ProgressTaskRows({
  task,
  last,
  action,
  onOpen,
}: {
  task: ProgressTaskSnapshot;
  last: boolean;
  action?: ReactNode;
  onOpen?: (() => void) | undefined;
}) {
  const theme = useTheme();
  const m = useMessages();
  const subtree = useBuildExpansion(task.ui?.presentation !== "compact");
  const lanesExpanded = subtree.expanded;
  const lanes = task.lanes.length;
  const headerAction = (
    <View layout={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
      {lanes > 0 && (
        <Pressable
          accessibilityTitle={
            lanesExpanded
              ? m(msg`Collapse lanes for ${{ build: task.label }}`)
              : m(msg`Expand lanes for ${{ build: task.label }}`)
          }
          onPress={subtree.toggle}
          layout={{
            flexDirection: "row",
            alignItems: "center",
            gap: 3,
            paddingHorizontal: 8,
            minHeight: 36,
          }}
        >
          <Text fontSize={11} color={theme.muted}>
            {m(
              msg`${plural({ lanes }, { one: part`${{ lanes }} lane`, other: part`${{ lanes }} lanes` })}`,
            )}
          </Text>
          <Icon
            name={lanesExpanded ? "chevron.up" : "chevron.down"}
            size={11}
            color={theme.muted}
          />
        </Pressable>
      )}
      {onOpen ? (
        <Pressable
          accessibilityTitle={task.threadId ? m(msg("Open thread")) : m(msg("System monitor"))}
          onPress={onOpen}
          layout={{ width: 36, height: 36, alignItems: "center", justifyContent: "center" }}
        >
          <Icon name="arrow.up.right" size={13} color={theme.muted} />
        </Pressable>
      ) : (
        action
      )}
    </View>
  );
  return (
    <BuildBranch last={last}>
      <View
        layout={{ paddingHorizontal: 11, paddingVertical: 9, borderWidth: 1 }}
        style={{ background: theme.groupedCard, borderColor: theme.borderSubtle, cornerRadius: 16 }}
      >
        <ProgressRow row={task} action={headerAction} />
        <TransferDisplay task={task} />
        {lanes > 0 && subtree.visible && (
          <View ref={subtree.ref} layout={{ paddingTop: 2 }}>
            <BuildLanes task={task} />
          </View>
        )}
      </View>
    </BuildBranch>
  );
}

function BuildLanes({ task }: { task: ProgressTaskSnapshot }) {
  const theme = useTheme();
  const { active, completed, completedLabel } = progressLanes(task, useMessages());
  const [open, setOpen] = useState(false);
  return (
    <View>
      {active.map((lane, index) => (
        <BuildBranch key={lane.id} last={index === active.length - 1}>
          <View layout={{ paddingLeft: 5, paddingVertical: 3 }}>
            <ProgressRow row={lane} lane />
          </View>
        </BuildBranch>
      ))}
      {completed.length > 0 && (
        <View layout={{ paddingTop: 4 }}>
          <Pressable
            accessibilityTitle={completedLabel}
            onPress={() => setOpen(!open)}
            layout={{ flexDirection: "row", alignItems: "center", gap: 6, minHeight: 36 }}
          >
            <Icon name={open ? "chevron.down" : "chevron.right"} size={12} color={theme.muted} />
            <Text color={theme.muted} fontSize={12}>
              {completedLabel}
            </Text>
          </Pressable>
          {open && (
            <View layout={{ paddingLeft: 18 }}>
              {completed.map((lane) => (
                <ProgressRow key={lane.id} lane row={lane} />
              ))}
            </View>
          )}
        </View>
      )}
    </View>
  );
}

function SingleBuildBody({ task }: { task: ProgressTaskSnapshot }) {
  const display = progressRow(task, useMessages());
  const theme = useTheme();
  const metrics = [display.rate, ...display.resources].filter(Boolean).join(" · ");
  const hasMeta = Boolean(display.detail || metrics);
  const lanes = task.lanes.length;
  if (!hasMeta && !display.transfer && lanes === 0) return null;
  return (
    <View>
      <View layout={{ height: 1 }} style={{ background: theme.borderSubtle }} />
      <View layout={{ paddingHorizontal: 10, paddingVertical: 8, gap: 8 }}>
        {hasMeta && (
          <View layout={{ gap: 2 }}>
            {!!display.detail && (
              <Text fontSize={12} color={theme.secondary} numberOfLines={2}>
                {display.detail}
              </Text>
            )}
            {!!metrics && (
              <Text fontSize={11} color={theme.muted} numberOfLines={0}>
                {metrics}
              </Text>
            )}
          </View>
        )}
        <TransferDisplay task={task} />
        {lanes > 0 && <BuildLanes key={task.id} task={task} />}
      </View>
    </View>
  );
}

function ProgressStrip({
  view,
  expanded,
  unified,
  onToggle,
  action,
}: {
  view: ReturnType<typeof progressOverview>;
  expanded: boolean;
  unified?: boolean;
  onToggle: () => void;
  action: ReactNode;
}) {
  const strip = progressStrip(view, useMessages());
  const compare = !expanded && strip.previews.length > 0;
  const hideResources = Boolean(expanded && view.single);
  const theme = useTheme();
  const color = progressColor(theme, strip.state);
  return (
    <View
      layout={{ overflow: "hidden" }}
      style={unified ? undefined : { background: theme.subtle, cornerRadius: 12 }}
    >
      <View layout={{ flexDirection: "row", alignItems: "center", paddingRight: 4 }}>
        <Pressable
          onPress={onToggle}
          accessibilityTitle={strip.accessibilityLabel}
          layout={{
            minHeight: 40,
            flex: 1,
            paddingHorizontal: 10,
            paddingVertical: 8,
            justifyContent: "center",
            gap: 4,
          }}
        >
          <View layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <View layout={{ width: 6, height: 6 }} style={{ background: color, cornerRadius: 3 }} />
            <Text
              layout={{ flex: 1 }}
              numberOfLines={1}
              fontSize={12}
              fontWeight="medium"
              color={theme.foreground}
            >
              {[strip.label, strip.detail].filter(Boolean).join(" · ")}
            </Text>
            {!!strip.stats && (
              <Text font={monoFont} fontSize={11} color={theme.foreground}>
                {strip.stats}
              </Text>
            )}
            {!compare && !hideResources && !!strip.resources && (
              <Text
                layout={{ flexShrink: 1, maxWidth: "35%" }}
                numberOfLines={1}
                fontSize={11}
                color={theme.muted}
              >
                {strip.resources}
              </Text>
            )}
            <Icon name={expanded ? "chevron.up" : "chevron.down"} size={12} color={theme.muted} />
          </View>
          {compare ? (
            <View layout={{ flexDirection: "row", gap: 14, paddingTop: 2, paddingBottom: 2 }}>
              {strip.previews.map((preview) => (
                <View key={preview.id} layout={{ flex: 1, minWidth: 0, gap: 4 }}>
                  <View layout={{ flexDirection: "row", gap: 4, alignItems: "center" }}>
                    <Text
                      layout={{ flex: 1 }}
                      numberOfLines={1}
                      fontSize={11}
                      color={theme.secondary}
                    >
                      {preview.label}
                    </Text>
                    <Text font={monoFont} fontSize={11} color={theme.foreground}>
                      {preview.value}
                    </Text>
                  </View>
                  <View
                    layout={{ height: 3, overflow: "hidden" }}
                    style={{ background: theme.subtleStrong, cornerRadius: 2 }}
                  >
                    <View
                      layout={{ height: 3, width: preview.width }}
                      style={{ background: progressColor(theme, preview.state), cornerRadius: 2 }}
                    />
                  </View>
                </View>
              ))}
            </View>
          ) : (
            !expanded &&
            !!strip.activity && (
              <Text
                numberOfLines={1}
                fontSize={11}
                color={theme.muted}
                layout={{ paddingLeft: 12 }}
              >
                {strip.activity}
              </Text>
            )
          )}
        </Pressable>
        {action}
      </View>
      {!compare && (
        <View layout={{ height: 2 }} style={{ background: theme.subtleStrong }}>
          <View layout={{ height: 2, width: strip.width }} style={{ background: color }} />
        </View>
      )}
    </View>
  );
}

export function ThreadProgressCard({
  environmentId,
  threadId,
  onOpenThread,
}: {
  environmentId: EnvironmentId;
  threadId?: string;
  onOpenThread?: (threadId: string) => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const result = useAtomValue(
    serverEnvironment.progressTasks({ environmentId, input: threadId ? { threadId } : {} }),
  );
  const allowed = useAtomValue(serverEnvironment.dismissProgressTask.permissionAtom(environmentId));
  const view = progressOverview(
    AsyncResult.isSuccess(result) ? result.value.tasks : [],
    m,
    threadId,
    useAtomValue(transferPreferencesAtom),
  );
  const tree = useBuildExpansion(view.defaultExpanded);
  const expanded = tree.expanded;
  if (!view.tasks.length) return null;

  function dismissAction(task: ProgressTaskSnapshot) {
    if (!threadId || !allowed) return null;
    return (
      <DismissProgress
        onPress={() => {
          void runAtomCommand(appAtomRegistry, serverEnvironment.dismissProgressTask, {
            environmentId,
            input: { id: task.id },
          });
        }}
      />
    );
  }
  const { single } = view;
  const unifiedSingle = Boolean(threadId && single);
  const cards =
    tree.visible &&
    !unifiedSingle &&
    view.tasks.map((task, index) => {
      const target = task.threadId;
      return (
        <ProgressTaskRows
          key={task.id}
          task={task}
          last={index === view.tasks.length - 1}
          action={!single && dismissAction(task)}
          onOpen={target && onOpenThread ? () => onOpenThread(target) : undefined}
        />
      );
    });

  return (
    <View>
      {unifiedSingle && single ? (
        <View
          layout={{ overflow: "hidden" }}
          style={{ background: theme.subtle, cornerRadius: 12 }}
        >
          <ProgressStrip
            view={view}
            expanded={expanded}
            unified
            onToggle={tree.toggle}
            action={dismissAction(single)}
          />
          {tree.visible && (
            <ScrollView
              contentInsetAdjustmentBehavior="never"
              layout={{ flex: undefined, maxHeight: 244 }}
            >
              <ScrollViewContent>
                <View ref={tree.ref}>
                  <SingleBuildBody task={single} />
                </View>
              </ScrollViewContent>
            </ScrollView>
          )}
        </View>
      ) : threadId ? (
        <>
          <ProgressStrip
            view={view}
            expanded={expanded}
            onToggle={tree.toggle}
            action={single && dismissAction(single)}
          />
          {tree.visible && (
            <ScrollView
              contentInsetAdjustmentBehavior="never"
              layout={{ flex: undefined, maxHeight: 244 }}
            >
              <ScrollViewContent>
                <View ref={tree.ref}>{cards}</View>
              </ScrollViewContent>
            </ScrollView>
          )}
        </>
      ) : (
        <>
          <Pressable
            onPress={tree.toggle}
            layout={{ minHeight: 34, flexDirection: "row", alignItems: "center", gap: 8 }}
          >
            <Text fontSize={14} fontWeight="medium" color={theme.foreground}>
              {m(msg("Active Builds & Lanes"))}
            </Text>
            <Text layout={{ flex: 1 }} fontSize={12} color={theme.muted}>
              {view.title}
            </Text>
            <Icon name={expanded ? "chevron.up" : "chevron.down"} size={12} color={theme.muted} />
          </Pressable>
          {tree.visible && <View ref={tree.ref}>{cards}</View>}
        </>
      )}
    </View>
  );
}
