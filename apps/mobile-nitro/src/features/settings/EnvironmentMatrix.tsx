import { MACHINE_SYMBOLS } from "@t3tools/client-runtime/machine-symbols";
import {
  type MatrixAside,
  type MatrixEnvironment,
  matrixColumnLabels,
  matrixColumnWidth,
  matrixCount,
  type MatrixRow,
  type MatrixState,
  matrixState,
  matrixStateLabel,
} from "@t3tools/client-runtime/environment-matrix";
import type { ProviderNote } from "@t3tools/client-runtime/providers-matrix";
import { msg, type Msg } from "gt-i18n";
import { Platform } from "nitro-ui-core";
import { Text, View } from "nitro-ui-renderer";
import type { ReactNode } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import {
  DisabledButtonOverlay,
  MenuChevron,
  type MenuItem,
  MenuOverlay,
} from "../../ui/MenuButton.tsx";
import { AccessibilityTitle, Pressable } from "../../ui/Pressable.tsx";
import { useSafeArea } from "../../ui/safeArea.ts";
import { useTheme } from "../../ui/theme.ts";
import { rem, useTextRoles } from "../../ui/typography.ts";
import { ProviderIcon } from "../modelPicker/ProviderIcon.tsx";
import { useScreenSize } from "../thread/embedWidth.ts";
import { ProviderStatusDot } from "./ProviderStatusDot.tsx";

// The leading edge of ActionRow, which ends the list.
const ROW_LEFT = 18;
const GRID_RIGHT = 4;
// The icon column every settings row has.
const ICON_GAP = 14;

export interface MatrixNote {
  readonly tone?: "danger" | "warning" | "muted";
  /** Read by screen readers only, for what tells the row apart when `text` leaves it out. */
  readonly accessibilityDetail?: string | undefined;
  /** A colored dot before the text, which then says a state the row needs no other word for. */
  readonly dot?: ProviderNote["dot"];
  readonly text: string | Msg;
}

function useCardWidth(): number {
  const { width } = useScreenSize();
  const insets = useSafeArea("left", "right");
  return Math.max(
    0,
    width - insets.left - insets.right - 2 * (Platform.OS === "ios" ? rem(1.25) : 16),
  );
}

/**
 * One row per thing, with its state on every environment: columns while labelled ones fit, plain
 * rows otherwise. `children` end the list, such as an Add row.
 */
export function EnvironmentMatrix<Row extends MatrixRow>(props: {
  readonly rows: ReadonlyArray<Row>;
  /** The connected environments; offline ones get no column. */
  readonly environments: ReadonlyArray<MatrixEnvironment>;
  readonly renderIcon: (row: Row) => ReactNode;
  readonly note: (row: Row) => MatrixNote | null;
  readonly aside?: (row: Row) => MatrixAside | null;
  /** Absent for a list that only shows states. */
  readonly onOpen?: (row: Row) => void;
  readonly title?: string;
  /** False for a list right under another one with the same columns. */
  readonly labelledColumns?: boolean;
  readonly footer?: string | undefined;
  /** With one environment, draws its state as in a column instead of writing it out. */
  readonly marks?: boolean;
  readonly children?: ReactNode;
}) {
  const m = useMessages();
  const size = useTextRoles();
  const width = useCardWidth();
  const { rows, environments } = props;
  const column =
    rows.length === 0 ? null : matrixColumnWidth(width, environments.length, size("body") / 16);
  const labelled = column !== null && props.labelledColumns !== false;
  return (
    <View layout={{ gap: 8 }}>
      {labelled ? (
        <ColumnHeader environments={environments} column={column} title={props.title} />
      ) : null}
      <GroupedSection
        separated
        {...(props.title === undefined || labelled ? {} : { title: props.title })}
        {...(props.footer ? { footer: props.footer } : {})}
      >
        {rows.map((row) => {
          const onPress = props.onOpen && (() => props.onOpen?.(row));
          if (column !== null) {
            return (
              <GridRow
                key={row.key}
                row={row}
                environments={environments}
                column={column}
                leading={props.renderIcon(row)}
                onPress={onPress}
              />
            );
          }
          const only =
            props.marks === true && environments.length === 1 ? environments[0] : undefined;
          const note = props.note(row);
          const saysState = note?.dot !== undefined && environments.length === 1;
          const count =
            only === undefined && !saysState ? matrixCount(row, environments) : undefined;
          return (
            <MatrixListRow
              key={row.key}
              leading={props.renderIcon(row)}
              title={row.name}
              aside={props.aside?.(row) ?? null}
              note={note}
              oneLine
              {...(count === undefined ? {} : { value: m(count) })}
              {...(only === undefined
                ? {}
                : { trailing: <StateMark state={matrixState(row, only)} /> })}
              chevron={onPress !== undefined}
              onPress={onPress}
            />
          );
        })}
        {props.children}
      </GroupedSection>
    </View>
  );
}

function ColumnHeader(props: {
  readonly environments: ReadonlyArray<MatrixEnvironment>;
  readonly column: number;
  readonly title: string | undefined;
}) {
  const theme = useTheme();
  const size = useTextRoles();
  const labels = matrixColumnLabels(props.environments);
  return (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "flex-start",
        paddingLeft: ROW_LEFT,
        paddingRight: GRID_RIGHT,
      }}
    >
      <View layout={{ flex: 1, alignSelf: "flex-end" }}>
        {props.title === undefined ? null : (
          <Text fontSize={size("footnote")} fontWeight="medium" color={theme.muted}>
            {props.title}
          </Text>
        )}
      </View>
      {props.environments.map((environment, index) => (
        <View
          key={environment.environmentId}
          layout={{
            width: props.column,
            alignItems: "center",
            gap: 4,
            paddingLeft: 2,
            paddingRight: 2,
          }}
        >
          <Icon name={MACHINE_SYMBOLS[environment.machine]} size={20} color={theme.iconMuted} />
          <Text fontSize={size("micro")} color={theme.muted} numberOfLines={2} textAlign="center">
            {labels[index]!}
          </Text>
        </View>
      ))}
    </View>
  );
}

function GridRow(props: {
  readonly row: MatrixRow;
  readonly environments: ReadonlyArray<MatrixEnvironment>;
  readonly column: number;
  readonly leading: ReactNode;
  readonly onPress: (() => void) | undefined;
}) {
  const theme = useTheme();
  const size = useTextRoles();
  const { row } = props;
  const { name, detail } = row.grid ?? row;
  return (
    <Pressable
      disabled={props.onPress === undefined}
      onPress={() => props.onPress?.()}
      layout={{
        flexDirection: "row",
        alignItems: "center",
        minHeight: rem(3.5),
        paddingTop: 8,
        paddingBottom: 8,
        paddingLeft: ROW_LEFT,
        paddingRight: GRID_RIGHT,
      }}
    >
      {props.leading}
      <View layout={{ flex: 1, paddingLeft: props.leading == null ? 0 : ICON_GAP }}>
        <Text fontSize={size("body")} color={theme.foreground} numberOfLines={1}>
          {name}
        </Text>
        {detail === undefined ? null : (
          <Text
            fontSize={size("caption")}
            color={row.detailTone === "warning" ? theme.warningForeground : theme.muted}
            numberOfLines={1}
          >
            {detail}
          </Text>
        )}
      </View>
      {props.environments.map((environment) => (
        <View
          key={environment.environmentId}
          layout={{ width: props.column, alignItems: "center", justifyContent: "center" }}
        >
          <StateMark state={matrixState(row, environment)} />
        </View>
      ))}
    </Pressable>
  );
}

function StateMark({ state }: { readonly state: MatrixState }) {
  const m = useMessages();
  const theme = useTheme();
  const size = useTextRoles();
  switch (state.kind) {
    case "none":
    case "offline":
      return (
        <View
          layout={{ width: 4, height: 4 }}
          style={{ background: theme.muted, cornerRadius: 2, opacity: 0.4 }}
        />
      );
    case "unknown":
      return (
        <Text fontSize={size("caption")} color={theme.muted}>
          {state.failed ? "?" : "…"}
        </Text>
      );
    case "time":
      return (
        <Text
          fontSize={size("caption")}
          fontWeight={state.now ? "medium" : "regular"}
          color={state.now ? theme.foreground : theme.muted}
          numberOfLines={1}
        >
          {m(state.text)}
        </Text>
      );
    case "off":
      return (
        <Text fontSize={size("caption")} color={theme.muted}>
          {m(matrixStateLabel(state))}
        </Text>
      );
    case "found":
      return (
        <View layout={{ flexDirection: "row", gap: 2 }}>
          {state.agents.slice(0, 2).map(({ driver }) => (
            <ProviderIcon key={driver} driver={driver} size={state.agents.length > 1 ? 15 : 18} />
          ))}
        </View>
      );
    case "on":
      return <Icon name="checkmark" size={17} color={theme.foreground} />;
    case "failed":
      return <Icon name="exclamationmark.triangle" size={17} color={theme.danger} />;
    case "sign-in":
      return <Icon name="key" size={17} color={theme.warningForeground} />;
    case "waiting":
      return <Icon name="person.badge.plus" size={17} color={theme.warningForeground} />;
  }
}

/** A plain row of the list and of a row's own page. */
export function MatrixListRow(props: {
  readonly title: string;
  readonly tone?: "action" | "danger";
  readonly aside?: MatrixAside | null;
  readonly note?: MatrixNote | null | undefined;
  /** Cuts the title and the note off after one line, where the row's page has them in full. */
  readonly oneLine?: boolean;
  readonly value?: string;
  readonly valueIcon?: ReactNode;
  /** Drawn as text. The whole row performs it, unless a menu takes the rest. */
  readonly action?: string;
  readonly actionTone?: "danger";
  /** Drawn last, such as a chevron that turns when the row opens. */
  readonly trailing?: ReactNode;
  readonly leading?: ReactNode;
  readonly chevron?: boolean;
  readonly dimmed?: boolean;
  readonly disabled?: boolean;
  readonly onPress?: (() => void) | undefined;
  /** Opens from the whole row, or from an ellipsis beside `action`. */
  readonly menu?: {
    readonly items: ReadonlyArray<MenuItem>;
    readonly onSelect: (id: string) => void;
  };
}) {
  const m = useMessages();
  const theme = useTheme();
  const size = useTextRoles();
  const { note, action, menu, onPress, aside } = props;
  const disabled = props.disabled === true;
  const lines = props.oneLine === true ? 1 : 0;
  const split = action !== undefined && menu !== undefined;
  const layout = {
    flexDirection: "row",
    alignItems: "center",
    gap: ICON_GAP,
    minHeight: rem(3.5),
    paddingTop: split ? 6 : 12,
    paddingBottom: split ? 6 : 12,
    paddingLeft: ROW_LEFT,
    paddingRight: split ? GRID_RIGHT : ROW_LEFT,
  } as const;
  const style = { opacity: props.dimmed === true || disabled ? 0.45 : 1 };
  const actionText =
    action === undefined ? null : (
      <Text
        fontSize={size("body")}
        color={props.actionTone === "danger" ? theme.danger : theme.primaryText}
      >
        {action}
      </Text>
    );
  const content = (
    <>
      {props.leading}
      <View layout={{ flex: 1, gap: 2 }}>
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Text
            fontSize={size("body")}
            color={
              props.tone === "action"
                ? theme.primaryText
                : props.tone === "danger"
                  ? theme.danger
                  : theme.foreground
            }
            numberOfLines={lines}
            layout={{ flexShrink: 1 }}
          >
            {props.title}
          </Text>
          {aside == null ? null : (
            <View
              layout={{
                flexDirection: "row",
                alignItems: "center",
                gap: 4,
                flexShrink: 0,
                maxWidth: "45%",
              }}
            >
              <Text
                fontSize={size("footnote")}
                color={theme.muted}
                numberOfLines={1}
                layout={{ flexShrink: 1 }}
              >
                {aside.text}
              </Text>
              {aside.notice === null ? null : (
                <Icon
                  name={aside.notice.isUpdate ? "arrow.up.circle" : "info.circle"}
                  size={15}
                  color={
                    aside.notice.tone === "warning" ? theme.warningForeground : theme.iconMuted
                  }
                />
              )}
            </View>
          )}
        </View>
        {note == null ? null : (
          <View layout={{ flexDirection: "row", alignItems: "center", gap: 7 }}>
            {note.dot === undefined ? null : <ProviderStatusDot tone={note.dot} />}
            <Text
              fontSize={size("footnote")}
              color={
                note.tone === "danger"
                  ? theme.danger
                  : note.tone === "warning"
                    ? theme.warningForeground
                    : theme.muted
              }
              numberOfLines={lines}
              layout={{ flexShrink: 1 }}
            >
              {m(note.text)}
            </Text>
          </View>
        )}
      </View>
      {props.valueIcon}
      {props.value === undefined ? null : (
        <Text
          fontSize={size("footnote")}
          color={theme.muted}
          numberOfLines={1}
          layout={{ maxWidth: "45%", flexShrink: 1 }}
        >
          {props.value}
        </Text>
      )}
      {split ? (
        <View layout={{ flexDirection: "row", alignItems: "center" }}>
          <Pressable
            disabled={disabled}
            onPress={() => onPress?.()}
            layout={{ minHeight: 44, justifyContent: "center", paddingLeft: 8, paddingRight: 8 }}
          >
            {actionText}
          </Pressable>
          <View layout={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}>
            <Icon name="ellipsis" size={18} color={theme.secondary} />
            <MenuOverlay
              items={menu.items}
              accessibilityTitle={m(msg`Actions for ${{ title: props.title }}`)}
              onSelect={menu.onSelect}
            />
          </View>
        </View>
      ) : (
        actionText
      )}
      {menu === undefined || split ? null : (
        <>
          <MenuChevron />
          <MenuOverlay
            items={menu.items}
            // The menu's native button covers the row, so its label carries the row's text.
            accessibilityTitle={[props.title, note == null ? undefined : m(note.text), props.value]
              .filter(Boolean)
              .join(", ")}
            onSelect={menu.onSelect}
          />
        </>
      )}
      {disabled && menu === undefined && onPress === undefined ? (
        <DisabledButtonOverlay
          accessibilityTitle={[props.title, note == null ? undefined : m(note.text), props.value]
            .filter(Boolean)
            .join(", ")}
        />
      ) : null}
      {props.trailing}
      {props.chevron === true ? (
        <View>
          <Icon name="chevron.right" size={16} color={theme.chevron} />
          {/* Over the whole row it would hide the name and note from touch exploration. */}
          {note?.accessibilityDetail === undefined ? null : (
            <AccessibilityTitle title={note.accessibilityDetail} />
          )}
        </View>
      ) : null}
    </>
  );
  return onPress === undefined || disabled || split ? (
    <View layout={layout} style={style}>
      {content}
    </View>
  ) : (
    <Pressable onPress={onPress} layout={layout} style={style}>
      {content}
    </Pressable>
  );
}
