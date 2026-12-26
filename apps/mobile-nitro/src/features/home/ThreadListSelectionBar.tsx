import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  resolveThreadListSnoozeMenuSelection,
  resolveThreadListSnoozePresets,
} from "@t3tools/client-runtime/state/thread-list";
import type { BulkThreadActionsPlan } from "@t3tools/client-runtime/state/thread-selection";
import type { SnoozePresetSetting } from "@t3tools/contracts/settings";
import { msg, part, plural } from "gt-i18n";
import { useEffect, useLayoutEffect, useRef } from "react";
import { Application, Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { environmentServerConfigsAtom } from "../../state/threadList.ts";
import { environmentThreadShells } from "../../state/threads.ts";
import { Icon } from "../../ui/Icon.tsx";
import { type MenuItem, MenuOverlay } from "../../ui/MenuButton.tsx";
import { useFloatingBottom } from "../../ui/bottomInsets.ts";
import { useSafeArea } from "../../ui/safeArea.ts";
import { useTheme } from "../../ui/theme.ts";
import { alert } from "../../ui/uikit.ts";
import * as Actions from "./threadListActions.ts";

/** Two-row floating selection bar height + bottom gap + breathing room. */
const SELECTION_BAR_HEIGHT = 128;
const NOOP_SELECT = () => {};

export function ThreadListSelectionBar(props: {
  readonly plan: BulkThreadActionsPlan;
  readonly selectedThreads: ReadonlyArray<EnvironmentThreadShell>;
  readonly canOperateSelected: boolean;
  readonly visibleCount: number;
  readonly allVisibleSelected: boolean;
  readonly busy?: boolean;
  readonly now: string;
  readonly snoozePresetSettings: ReadonlyArray<SnoozePresetSetting> | undefined;
  readonly onCancel: () => void;
  readonly onToggleSelectAll: () => void;
  readonly onSettle: () => void;
  readonly onUnsettle: () => void;
  readonly onSnooze: (snoozedUntil: string) => void;
  readonly onUnsnooze: () => void;
  readonly onPin: () => void;
  readonly onUnpin: () => void;
  readonly onRegenerateTitles: () => void;
  readonly onMarkUnread: () => void;
  readonly onGroup: (id: string) => void;
  readonly onArchive: () => void;
  readonly onDelete: () => void;
  readonly onClearanceChange?: (clearance: number) => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const insets = useSafeArea("left", "right");
  const bottomOffset = useFloatingBottom(12);
  const clearance = bottomOffset + SELECTION_BAR_HEIGHT;
  const { onClearanceChange, onSnooze } = props;
  const onSnoozeRef = useRef(onSnooze);
  useLayoutEffect(() => {
    onSnoozeRef.current = onSnooze;
  }, [onSnooze]);
  const barAliveRef = useRef({ alive: true });
  useEffect(() => {
    const token = { alive: true };
    barAliveRef.current = token;
    return () => {
      token.alive = false;
    };
  }, []);
  useEffect(() => {
    onClearanceChange?.(clearance);
    return () => {
      onClearanceChange?.(0);
    };
  }, [clearance, onClearanceChange]);

  const { plan, selectedThreads } = props;
  const selectedCount = selectedThreads.length;
  const busy = props.busy === true;
  const isSubset = (targetCount: number) =>
    selectedCount > 0 && targetCount > 0 && targetCount < selectedCount;

  const settleLabel = isSubset(plan.settle.length)
    ? m(msg`Settle (${{ count: plan.settle.length }})`)
    : m(msg({ context: "verb, thread action" })`Settle`);
  const unsettleLabel = isSubset(plan.unsettle.length)
    ? m(msg`Un-settle (${{ count: plan.unsettle.length }})`)
    : m(msg({ context: "verb, thread action" })`Un-settle`);
  const archiveLabel = isSubset(plan.archive.length)
    ? m(msg`Archive (${{ count: plan.archive.length }})`)
    : m(msg({ context: "verb, thread action" })`Archive`);
  const snoozeLabel = isSubset(plan.snooze.length)
    ? m(msg`Snooze (${{ count: plan.snooze.length }})`)
    : m(msg({ context: "verb, thread action" })`Snooze`);
  const wakeLabel = isSubset(plan.unsnooze.length)
    ? m(msg`Wake (${{ count: plan.unsnooze.length }})`)
    : m(msg({ context: "verb, thread action" })`Wake`);
  const pinLabel = isSubset(plan.pin.length)
    ? m(msg`Pin (${{ count: plan.pin.length }})`)
    : m(msg({ context: "verb, thread action" })`Pin`);
  const unpinLabel = isSubset(plan.unpin.length)
    ? m(msg`Unpin (${{ count: plan.unpin.length }})`)
    : m(msg({ context: "verb, thread action" })`Unpin`);
  const regenerateTitlesLabel = isSubset(plan.regenerateTitle.length)
    ? m(msg`Regenerate titles (${{ count: plan.regenerateTitle.length }})`)
    : m(msg("Regenerate titles"));
  const markUnreadLabel = isSubset(plan.markUnread.length)
    ? m(msg`Mark unread (${{ count: plan.markUnread.length }})`)
    : m(msg("Mark unread"));
  const deleteLabel = isSubset(plan.delete.length)
    ? m(msg`Delete (${{ count: plan.delete.length }})`)
    : m(msg({ context: "verb, thread action" })`Delete`);

  const displayedSnoozePresets =
    plan.snooze.length > 0
      ? resolveThreadListSnoozePresets(
          { secondary: "snooze", now: props.now, presets: props.snoozePresetSettings },
          m,
        )
      : [];
  const snoozeMenuItems: MenuItem[] = [
    ...displayedSnoozePresets.map((preset) => ({
      id: `snooze:${preset.id}`,
      title: preset.label,
      subtitle: preset.whenLabel,
      group: "",
      on: false,
    })),
    {
      id: "snooze:custom",
      title: m(msg({ context: "custom snooze time" })`Custom…`),
      group: "",
      on: false,
    },
  ];

  const handleSnoozeSelection = (id: string) => {
    if (id === "snooze:custom") {
      const token = barAliveRef.current;
      void Actions.chooseCustomSnooze().then((snoozedUntil) => {
        if (!token.alive || snoozedUntil === undefined) return;
        onSnoozeRef.current(snoozedUntil);
      });
      return;
    }
    const selection = resolveThreadListSnoozeMenuSelection({
      event: id,
      displayedPresets: displayedSnoozePresets,
      now: new Date(),
      presets: props.snoozePresetSettings,
      resolve: m,
    });
    if (selection._tag === "selected") {
      props.onSnooze(selection.preset.snoozedUntil);
    } else if (selection._tag === "expired") {
      alert(
        m(msg("Could not snooze thread")),
        m(msg("That snooze time has passed. Choose another time.")),
      );
    }
  };

  const primaryMeta =
    plan.primaryAction === "unsettle"
      ? {
          label: unsettleLabel,
          icon: "arrow.uturn.backward",
          disabled: busy || plan.unsettle.length === 0,
          onPress: props.onUnsettle,
        }
      : plan.primaryAction === "archive"
        ? {
            label: archiveLabel,
            icon: "archivebox",
            disabled: busy || plan.archive.length === 0,
            onPress: props.onArchive,
          }
        : {
            label: settleLabel,
            icon: "checkmark",
            disabled: busy || plan.settle.length === 0,
            onPress: props.onSettle,
          };

  const secondaryIsWake = plan.secondaryAction === "unsnooze";
  const secondaryEnabled =
    !busy && (secondaryIsWake ? plan.unsnooze.length > 0 : plan.snooze.length > 0);
  const secondaryLabel = secondaryIsWake ? wakeLabel : snoozeLabel;

  const configs = useAtomValue(environmentServerConfigsAtom);
  const listedGroups = useAtomValue(environmentThreadShells.listedThreadGroupsAtom);
  const canGroup =
    props.canOperateSelected &&
    selectedThreads.every(
      (thread) => configs.get(thread.environmentId)?.settings.threadGroupsEnabled === true,
    );
  const grouped = selectedThreads.some((thread) => thread.group);
  // MenuOverlay has no submenus, so the groups are a titled section of the menu.
  const groupSection = {
    group: grouped
      ? m(msg({ context: "submenu, moves a thread into another thread group" })`Move to group`)
      : m(msg({ context: "submenu, adds a thread to a thread group" })`Add to group`),
    on: false,
  };
  const groupItems: MenuItem[] = [
    ...listedGroups
      .filter((group) => selectedThreads.some((thread) => thread.group?.id !== group.id))
      .map(({ id, name }) => ({ ...groupSection, id: `group:join:${id}`, title: name })),
    { ...groupSection, id: "group:new", title: m(msg("New group…")), systemImage: "plus" },
  ];

  const moreItems: MenuItem[] = [
    ...(plan.primaryAction !== "unsettle" && plan.unsettle.length > 0
      ? [
          {
            id: "unsettle",
            title: unsettleLabel,
            systemImage: "arrow.uturn.backward",
            group: "",
            on: false,
          },
        ]
      : []),
    ...(!secondaryIsWake && plan.unsnooze.length > 0
      ? [{ id: "unsnooze", title: wakeLabel, systemImage: "clock", group: "", on: false }]
      : []),
    ...(secondaryIsWake && plan.snooze.length > 0
      ? [{ id: "snooze:custom", title: snoozeLabel, systemImage: "clock", group: "", on: false }]
      : []),
    ...(plan.pin.length > 0
      ? [{ id: "pin", title: pinLabel, systemImage: "pin", group: "", on: false }]
      : []),
    ...(plan.unpin.length > 0
      ? [{ id: "unpin", title: unpinLabel, systemImage: "pin.slash", group: "", on: false }]
      : []),
    ...(plan.regenerateTitle.length > 0
      ? [
          {
            id: "regenerate-title",
            title: regenerateTitlesLabel,
            systemImage: "arrow.clockwise",
            group: "",
            on: false,
          },
        ]
      : []),
    ...(plan.markUnread.length > 0
      ? [
          {
            id: "mark-unread",
            title: markUnreadLabel,
            systemImage: "envelope.badge",
            group: "",
            on: false,
          },
        ]
      : []),
    ...(canGroup && grouped
      ? [
          {
            id: "group:remove",
            title: m(msg("Remove from group")),
            systemImage: "minus",
            group: "",
            on: false,
          },
        ]
      : []),
    ...(plan.primaryAction !== "archive" && plan.archive.length > 0
      ? [{ id: "archive", title: archiveLabel, systemImage: "archivebox", group: "", on: false }]
      : []),
    ...(plan.delete.length > 0
      ? [
          {
            id: "delete",
            title: deleteLabel,
            systemImage: "trash",
            destructive: true,
            group: "",
            on: false,
          },
        ]
      : []),
    ...(canGroup && selectedCount > 0 ? groupItems : []),
  ];

  const handleMoreSelect = (id: string) => {
    if (id === "unsettle") props.onUnsettle();
    else if (id === "unsnooze") props.onUnsnooze();
    else if (id === "pin") props.onPin();
    else if (id === "unpin") props.onUnpin();
    else if (id === "regenerate-title") props.onRegenerateTitles();
    else if (id === "mark-unread") props.onMarkUnread();
    else if (id === "archive") props.onArchive();
    else if (id === "delete") props.onDelete();
    else if (id.startsWith("group:")) props.onGroup(id);
    else if (id.startsWith("snooze:")) handleSnoozeSelection(id);
  };

  const countLabel =
    selectedCount === 0
      ? m(msg("Select threads"))
      : m(
          msg`${plural(
            { count: selectedCount },
            {
              one: part`${{ count: selectedCount }} selected`,
              other: part`${{ count: selectedCount }} selected`,
            },
          )}`,
        );

  const selectAllLabel = props.allVisibleSelected ? m(msg("Deselect all")) : m(msg("Select all"));
  const selectAllEnabled = !busy && props.visibleCount > 0;

  return (
    <View
      layout={{
        position: "absolute",
        left: insets.left + 16,
        right: insets.right + 16,
        bottom: bottomOffset,
      }}
    >
      <View
        layout={{
          borderWidth: 1,
          paddingLeft: 12,
          paddingRight: 12,
          paddingTop: 8,
          paddingBottom: 12,
          gap: 8,
          overflow: "hidden",
        }}
        style={{
          background: theme.composerSurface,
          borderColor: theme.composerBorder,
          cornerRadius: 22,
          boxShadow: Application.supportsShadows
            ? [{ offsetX: 0, offsetY: 4, blurRadius: 16, color: theme.composerShadow }]
            : undefined,
        }}
      >
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <View
            layout={{
              width: 36,
              height: 36,
              alignItems: "center",
              justifyContent: "center",
            }}
            style={{ opacity: busy ? 0.45 : 1 }}
          >
            <Icon name="xmark" size={16} color={theme.icon} />
            {busy ? null : (
              <MenuOverlay
                items={[]}
                onSelect={NOOP_SELECT}
                onPress={props.onCancel}
                accessibilityTitle={m(msg("Cancel selection"))}
              />
            )}
          </View>
          <Text
            fontSize={14}
            fontWeight="semibold"
            color={theme.foreground}
            numberOfLines={1}
            iosRenderer="core-text"
            layout={{ flex: 1, minWidth: 0 }}
          >
            {countLabel}
          </Text>
          <View
            layout={{
              minHeight: 36,
              paddingLeft: 8,
              paddingRight: 8,
              justifyContent: "center",
            }}
            style={{ opacity: selectAllEnabled ? 1 : 0.45 }}
          >
            <Text
              fontSize={14}
              fontWeight="medium"
              color={theme.primaryText}
              numberOfLines={1}
              iosRenderer="core-text"
            >
              {selectAllLabel}
            </Text>
            {selectAllEnabled ? (
              <MenuOverlay
                items={[]}
                onSelect={NOOP_SELECT}
                onPress={props.onToggleSelectAll}
                accessibilityTitle={selectAllLabel}
              />
            ) : null}
          </View>
        </View>
        <View layout={{ height: 1 }} style={{ background: theme.borderSubtle }} />
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <View
            layout={{
              flex: 1,
              minHeight: 42,
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "center",
              gap: 6,
              paddingLeft: 12,
              paddingRight: 12,
            }}
            style={{
              background: primaryMeta.disabled ? theme.subtleStrong : theme.primary,
              cornerRadius: 21,
            }}
          >
            <Icon
              name={primaryMeta.icon}
              size={15}
              color={primaryMeta.disabled ? theme.muted : theme.primaryForeground}
            />
            <Text
              fontSize={14}
              fontWeight="medium"
              color={primaryMeta.disabled ? theme.muted : theme.primaryForeground}
              numberOfLines={1}
              iosRenderer="core-text"
              layout={{ flexShrink: 1 }}
            >
              {primaryMeta.label}
            </Text>
            {primaryMeta.disabled ? null : (
              <MenuOverlay
                items={[]}
                onSelect={NOOP_SELECT}
                onPress={primaryMeta.onPress}
                accessibilityTitle={primaryMeta.label}
              />
            )}
          </View>

          <View
            layout={{
              flex: 1,
              minHeight: 42,
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "center",
              gap: 6,
              paddingLeft: 12,
              paddingRight: 12,
            }}
            style={{
              background: secondaryEnabled ? theme.secondaryButton : theme.subtleStrong,
              cornerRadius: 21,
            }}
          >
            <Icon
              name="clock"
              size={15}
              color={secondaryEnabled ? theme.secondaryButtonForeground : theme.muted}
            />
            <Text
              fontSize={14}
              fontWeight="medium"
              color={secondaryEnabled ? theme.secondaryButtonForeground : theme.muted}
              numberOfLines={1}
              iosRenderer="core-text"
              layout={{ flexShrink: 1 }}
            >
              {secondaryLabel}
            </Text>
            {secondaryEnabled ? (
              secondaryIsWake ? (
                <MenuOverlay
                  items={[]}
                  onSelect={NOOP_SELECT}
                  onPress={props.onUnsnooze}
                  accessibilityTitle={secondaryLabel}
                />
              ) : (
                <MenuOverlay
                  items={snoozeMenuItems}
                  accessibilityTitle={secondaryLabel}
                  onSelect={handleSnoozeSelection}
                />
              )
            ) : null}
          </View>

          <View
            layout={{
              width: 42,
              height: 42,
              alignItems: "center",
              justifyContent: "center",
            }}
            style={{
              background:
                !busy && moreItems.length > 0 ? theme.secondaryButton : theme.subtleStrong,
              cornerRadius: 21,
            }}
          >
            <Icon
              name="ellipsis"
              size={18}
              color={!busy && moreItems.length > 0 ? theme.secondaryButtonForeground : theme.muted}
            />
            {!busy && moreItems.length > 0 ? (
              <MenuOverlay
                items={moreItems}
                accessibilityTitle={m(msg("More actions"))}
                onSelect={handleMoreSelect}
              />
            ) : null}
          </View>
        </View>
      </View>
    </View>
  );
}
