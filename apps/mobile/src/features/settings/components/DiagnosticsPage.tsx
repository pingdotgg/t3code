import {
  DIAGNOSTICS_ROW_LIMIT,
  type DiagnosticsRow,
  type DiagnosticsSection,
  type DiagnosticsText,
} from "@t3tools/client-runtime/server-diagnostics";
import { useGT, useMessages } from "gt-react-native";
import { type ComponentProps, type ReactNode, useState } from "react";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { ENVIRONMENT_MACHINE_SYMBOLS } from "../../../components/EnvironmentMachineSymbol";
import { AppText as Text } from "../../../components/ui/AppText";
import * as Dialog from "../../../components/ui/Dialog";
import { ListActionRow } from "../../../components/ui/ListActionRow";
import { ListRow } from "../../../components/ui/ListRow";
import { ListRowLayout } from "../../../components/ui/ListRowLayout";
import { RefreshControl } from "../../../components/ui/RefreshControl";
import { ScreenScrollView } from "../../../components/ui/ScreenScrollView";
import { useFormattingLocale } from "../../../i18n/formattingLocale";
import { copyTextWithHaptic } from "../../../lib/copyTextWithHaptic";
import { SettingsScreen } from "./SettingsScreen";
import { SettingsSection } from "./SettingsSection";

export function useDiagnosticsText(): DiagnosticsText {
  return { resolve: useMessages(), locale: useFormattingLocale() };
}

/** A page of what a server reports, read again by pulling down. */
export function DiagnosticsPage(props: {
  readonly title: string;
  /** The environment a page is about, when it is about one. */
  readonly subtitle?: string | undefined;
  readonly menus?: ComponentProps<typeof SettingsScreen>["menus"];
  readonly refreshing: boolean;
  readonly onRefresh: () => void;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  return (
    <SettingsScreen
      title={props.title}
      subtitle={props.subtitle}
      menus={props.menus}
      refresh={{
        accessibilityLabel: gt`Refresh`,
        disabled: props.refreshing,
        onPress: props.onRefresh,
      }}
    >
      <ScreenScrollView
        className="flex-1"
        alwaysBounceVertical
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
        refreshControl={
          <RefreshControl refreshing={props.refreshing} onRefresh={props.onRefresh} />
        }
      >
        {props.children}
      </ScreenScrollView>
    </SettingsScreen>
  );
}

export function DiagnosticsNote(props: { readonly children: string }) {
  return <Text className="px-2 text-base text-foreground-muted">{props.children}</Text>;
}

/** One line of a list. Tapping it shows the rest, or opens what `onPress` leads to. */
export function DiagnosticsListRow(props: {
  readonly row: DiagnosticsRow;
  readonly onPress?: (() => void) | undefined;
}) {
  const gt = useGT();
  const { row } = props;
  const { detail, copy } = row;
  const content = {
    label: row.title,
    ...(row.machine === undefined ? {} : { icon: ENVIRONMENT_MACHINE_SYMBOLS[row.machine] }),
    oneLine: true,
    oneLineLabel: true,
    ...(row.value === undefined ? {} : { detail: row.value }),
    ...(row.line === undefined
      ? {}
      : row.danger
        ? { problem: row.line }
        : { description: row.line }),
  };
  const open =
    props.onPress ??
    (detail === undefined
      ? undefined
      : () =>
          Dialog.alert(row.title, detail, [
            { text: gt`Close`, style: "cancel" },
            ...(copy === undefined
              ? []
              : [{ text: copy.label, onPress: () => copyTextWithHaptic(copy.text) }]),
          ]));
  return open === undefined ? (
    <ListRowLayout {...content} />
  ) : (
    <ListRow {...content} onPress={open} />
  );
}

/** A list that starts with its first rows, so what is below it stays close. */
export function DiagnosticsListSection(props: {
  readonly section: DiagnosticsSection;
  readonly onPressRow?: (key: string) => void;
  readonly children?: ReactNode;
}) {
  const gt = useGT();
  const [all, setAll] = useState(false);
  const { section, onPressRow } = props;
  const { rows } = section;
  // One more row takes no more room than the button that would show it.
  const long = rows.length > DIAGNOSTICS_ROW_LIMIT + 1;
  return (
    <SettingsSection
      title={section.title}
      {...(section.footer === undefined ? {} : { footer: section.footer })}
    >
      {rows.length === 0 && section.empty !== undefined ? (
        <Text className="px-4 py-4 text-foreground-muted">{section.empty}</Text>
      ) : null}
      {(long && !all ? rows.slice(0, DIAGNOSTICS_ROW_LIMIT) : rows).map((row) => (
        <DiagnosticsListRow
          key={row.key}
          row={row}
          onPress={onPressRow && (() => onPressRow(row.key))}
        />
      ))}
      {long ? (
        <ListActionRow
          label={all ? gt`Show less` : gt`Show all ${{ count: rows.length }}`}
          onPress={() => setAll(!all)}
        />
      ) : null}
      {props.children}
    </SettingsSection>
  );
}
