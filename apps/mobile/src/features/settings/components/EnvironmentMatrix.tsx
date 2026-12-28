import {
  type MatrixAside,
  type MatrixEnvironment,
  matrixColumnLabels,
  matrixColumnWidth,
  matrixCount,
  type MatrixRow,
  matrixRowLabel,
  type MatrixState,
  matrixState,
  matrixStateLabel,
} from "@t3tools/client-runtime/environment-matrix";
import type { ProviderNote } from "@t3tools/client-runtime/providers-matrix";
import { type Msg, useMessages } from "gt-react-native";
import { useState, type ReactNode } from "react";
import { useWindowDimensions, View } from "react-native";

import { EnvironmentMachineSymbol } from "../../../components/EnvironmentMachineSymbol";
import { ProviderIcon } from "../../../components/ProviderIcon";
import { SymbolView } from "../../../components/ui/AppSymbol";
import { AppText as Text } from "../../../components/ui/AppText";
import { RowPressable } from "../../../components/ui/RowPressable";
import { useControlTheme } from "../../../components/ui/useControlTheme";
import { MOBILE_TYPOGRAPHY } from "../../../lib/typography";
import { cn } from "../../../lib/cn";
import { ProviderStatusDot } from "./ProviderStatusDot";
import { SettingsSection } from "./SettingsSection";

const NOTE_CLASS_NAMES = {
  danger: "text-danger-foreground",
  warning: "text-warning-foreground",
  muted: "text-foreground-muted",
} as const;

export interface MatrixNote {
  readonly tone?: keyof typeof NOTE_CLASS_NAMES;
  /** A colored dot before the text, which then says a state the row needs no other word for. */
  readonly dot?: ProviderNote["dot"];
  readonly text: string;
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
  readonly note: (row: Row) => (Omit<MatrixNote, "text"> & { readonly text: string | Msg }) | null;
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
  const { rows, environments } = props;
  const { fontScale } = useWindowDimensions();
  const { fontSize } = useControlTheme();
  const [width, setWidth] = useState(0);
  const column =
    rows.length === 0
      ? null
      : matrixColumnWidth(
          width,
          environments.length,
          (fontScale * fontSize) / MOBILE_TYPOGRAPHY.body.fontSize,
        );
  const labelled = column !== null && props.labelledColumns !== false;
  return (
    <View className="gap-2" onLayout={(event) => setWidth(event.nativeEvent.layout.width)}>
      {labelled ? (
        <ColumnHeader environments={environments} column={column} title={props.title} />
      ) : null}
      {width === 0 ? null : (
        <SettingsSection
          separated
          {...(props.title === undefined || labelled ? {} : { title: props.title })}
          {...(props.footer ? { footer: props.footer } : {})}
        >
          {rows.map((row) => {
            const label = matrixRowLabel(row, environments, m);
            const onPress = props.onOpen && (() => props.onOpen?.(row));
            if (column !== null) {
              return (
                <GridRow
                  key={row.key}
                  row={row}
                  environments={environments}
                  column={column}
                  leading={props.renderIcon(row)}
                  accessibilityLabel={label}
                  onPress={onPress}
                />
              );
            }
            const note = props.note(row);
            const aside = props.aside?.(row) ?? null;
            const saysState = note?.dot !== undefined && environments.length === 1;
            const only = props.marks && environments.length === 1 ? environments[0] : undefined;
            const count =
              only === undefined && !saysState ? matrixCount(row, environments) : undefined;
            return (
              <MatrixListRow
                key={row.key}
                leading={props.renderIcon(row)}
                title={row.name}
                {...(saysState && row.detail !== undefined ? { detail: row.detail } : {})}
                aside={aside}
                note={note === null ? null : { ...note, text: m(note.text) }}
                oneLine
                {...(count === undefined ? {} : { value: m(count) })}
                {...(only === undefined
                  ? {}
                  : {
                      trailing: (
                        <View className="min-h-11 w-10 items-center justify-center">
                          <StateMark state={matrixState(row, only)} />
                        </View>
                      ),
                    })}
                accessibilityLabel={
                  saysState
                    ? [row.name, row.detail, aside?.text, aside?.notice?.text, m(note.text)]
                        .filter(Boolean)
                        .join(", ")
                    : label
                }
                chevron={onPress !== undefined}
                onPress={onPress}
              />
            );
          })}
          {props.children}
        </SettingsSection>
      )}
    </View>
  );
}

function ColumnHeader(props: {
  readonly environments: ReadonlyArray<MatrixEnvironment>;
  readonly column: number;
  readonly title: string | undefined;
}) {
  const labels = matrixColumnLabels(props.environments);
  return (
    <View className="flex-row items-start pl-4 pr-1">
      <View className="min-w-0 flex-1 self-end">
        {props.title === undefined ? null : (
          <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
            {props.title}
          </Text>
        )}
      </View>
      {props.environments.map((environment, index) => (
        // Every row already says each environment's name with its state.
        <View
          key={environment.environmentId}
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          className="items-center gap-1"
          style={{ width: props.column }}
        >
          <EnvironmentMachineSymbol
            kind={environment.machine}
            size={20}
            tintColorClassName="accent-icon-muted"
          />
          <Text
            textRole="micro"
            numberOfLines={2}
            className="px-0.5 text-center text-foreground-muted"
          >
            {labels[index]}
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
  readonly accessibilityLabel: string;
  readonly onPress: (() => void) | undefined;
}) {
  const { row } = props;
  const { name, detail } = row.grid ?? row;
  return (
    <RowPressable
      accessibilityRole={props.onPress ? "button" : "text"}
      accessibilityLabel={props.accessibilityLabel}
      disabled={!props.onPress}
      onPress={props.onPress}
      className="bg-grouped-card active:opacity-60"
    >
      <View className="min-h-14 flex-row items-center py-2 pl-4 pr-1">
        <LeadingIcon>{props.leading}</LeadingIcon>
        <View className={cn("min-w-0 flex-1", props.leading != null && "pl-3")}>
          <Text textRole="body" numberOfLines={1}>
            {name}
          </Text>
          {detail === undefined ? null : (
            <Text
              textRole="caption"
              numberOfLines={1}
              className={NOTE_CLASS_NAMES[row.detailTone ?? "muted"]}
            >
              {detail}
            </Text>
          )}
        </View>
        {props.environments.map((environment) => (
          <View
            key={environment.environmentId}
            className="items-center justify-center"
            style={{ width: props.column }}
          >
            <StateMark state={matrixState(row, environment)} />
          </View>
        ))}
      </View>
    </RowPressable>
  );
}

function StateMark({ state }: { readonly state: MatrixState }) {
  const m = useMessages();
  switch (state.kind) {
    case "none":
    case "offline":
      return <View className="size-1 rounded-full bg-foreground-muted opacity-40" />;
    case "unknown":
      return (
        <Text textRole="caption" className="text-foreground-muted">
          {state.failed ? "?" : "…"}
        </Text>
      );
    case "off":
    case "time":
      return (
        <Text
          textRole="caption"
          numberOfLines={1}
          className={
            state.kind === "time" && state.now
              ? "font-t3-medium text-foreground"
              : "text-foreground-muted"
          }
        >
          {m(matrixStateLabel(state))}
        </Text>
      );
    case "found":
      return (
        <View className="flex-row gap-0.5">
          {state.agents.slice(0, 2).map(({ driver }) => (
            <ProviderIcon key={driver} provider={driver} size={state.agents.length > 1 ? 15 : 18} />
          ))}
        </View>
      );
    case "on":
    case "failed":
    case "sign-in":
    case "waiting":
      return (
        <SymbolView
          name={
            state.kind === "on"
              ? "checkmark"
              : state.kind === "failed"
                ? "exclamationmark.triangle"
                : state.kind === "waiting"
                  ? "person.badge.plus"
                  : "key"
          }
          size={17}
          tintColorClassName={
            state.kind === "on"
              ? "accent-foreground"
              : state.kind === "failed"
                ? "accent-danger-foreground"
                : "accent-warning-foreground"
          }
          type="monochrome"
          weight="medium"
        />
      );
  }
}

/** The icon column every settings row has. */
function LeadingIcon(props: { readonly children: ReactNode }) {
  return props.children == null ? null : (
    <View className="size-6 items-center justify-center">{props.children}</View>
  );
}

/** A plain row of the list and of a row's own page. */
export function MatrixListRow(props: {
  readonly title: string;
  readonly detail?: string | undefined;
  readonly tone?: "action" | "danger";
  readonly aside?: MatrixAside | null;
  readonly note?: MatrixNote | null | undefined;
  /** Cuts the title and the note off after one line, where the row's page has them in full. */
  readonly oneLine?: boolean;
  /** Keeps the end of both, for IDs that only differ there. */
  readonly cutMiddle?: boolean;
  readonly value?: string;
  /** The row's action, drawn as text: the whole row performs it. */
  readonly action?: string;
  readonly actionTone?: "danger";
  readonly leading?: ReactNode;
  readonly trailing?: ReactNode;
  readonly chevron?: boolean;
  readonly dimmed?: boolean;
  readonly disabled?: boolean;
  readonly accessibilityLabel?: string;
  readonly onPress?: (() => void) | undefined;
}) {
  const { onPress, note, value, action, aside } = props;
  const lines = props.oneLine ? 1 : undefined;
  const ellipsizeMode = props.cutMiddle ? "middle" : "tail";
  const interactive = onPress !== undefined && !props.disabled;
  const content = (
    <View
      className={cn(
        "min-h-14 flex-row items-center gap-3 px-4 py-3",
        (props.dimmed || props.disabled) && "opacity-45",
        props.trailing !== undefined && "py-1.5 pr-1",
      )}
    >
      <LeadingIcon>{props.leading}</LeadingIcon>
      <View className="min-w-0 flex-1 gap-0.5">
        <View className="flex-row items-center gap-2">
          <Text
            textRole="body"
            numberOfLines={lines}
            ellipsizeMode={ellipsizeMode}
            className={cn(
              "shrink",
              props.tone === "action"
                ? "text-primary-text"
                : props.tone === "danger"
                  ? "text-danger-foreground"
                  : "text-foreground",
            )}
          >
            {props.title}
          </Text>
          {aside ? (
            <View className="max-w-[45%] shrink-0 flex-row items-center gap-1">
              <Text textRole="footnote" numberOfLines={1} className="shrink text-foreground-muted">
                {aside.text}
              </Text>
              {aside.notice === null ? null : (
                <SymbolView
                  name={aside.notice.isUpdate ? "arrow.up.circle" : "info.circle"}
                  size={15}
                  tintColorClassName={
                    aside.notice.tone === "warning"
                      ? "accent-warning-foreground"
                      : "accent-icon-muted"
                  }
                  type="monochrome"
                />
              )}
            </View>
          ) : null}
        </View>
        {props.detail ? (
          <Text
            textRole="footnote"
            numberOfLines={lines}
            ellipsizeMode={ellipsizeMode}
            className="text-foreground-muted"
          >
            {props.detail}
          </Text>
        ) : null}
        {note ? (
          <View className="flex-row items-center gap-1">
            {note.dot === undefined ? null : <ProviderStatusDot tone={note.dot} />}
            <Text
              textRole="footnote"
              numberOfLines={lines}
              ellipsizeMode={ellipsizeMode}
              className={cn("shrink", NOTE_CLASS_NAMES[note.tone ?? "muted"])}
            >
              {note.text}
            </Text>
          </View>
        ) : null}
      </View>
      {value === undefined ? null : (
        <Text
          textRole="footnote"
          numberOfLines={1}
          className="max-w-[45%] shrink text-foreground-muted"
        >
          {value}
        </Text>
      )}
      {action === undefined ? null : (
        <Text
          textRole="body"
          className={props.actionTone === "danger" ? "text-danger-foreground" : "text-primary-text"}
        >
          {action}
        </Text>
      )}
      {props.trailing}
      {props.chevron ? (
        <SymbolView
          name="chevron.right"
          size={16}
          tintColorClassName="accent-chevron"
          type="monochrome"
          weight="semibold"
        />
      ) : null}
    </View>
  );
  if (onPress === undefined) {
    return props.accessibilityLabel === undefined ? (
      content
    ) : (
      <View accessible accessibilityLabel={props.accessibilityLabel}>
        {content}
      </View>
    );
  }
  return (
    <RowPressable
      accessibilityRole="button"
      accessibilityLabel={
        props.accessibilityLabel ??
        [action, props.title, props.detail, note?.text, value].filter(Boolean).join(", ")
      }
      accessibilityState={{ disabled: !interactive }}
      disabled={!interactive}
      onPress={onPress}
      className="bg-grouped-card active:opacity-60"
    >
      {content}
    </RowPressable>
  );
}
