import {
  DIAGNOSTICS_ROW_LIMIT,
  type DiagnosticsRow,
  type DiagnosticsSection,
  type DiagnosticsText,
} from "@t3tools/client-runtime/server-diagnostics";
import { msg } from "gt-i18n";
import { View } from "nitro-ui-renderer";
import { type ComponentProps, type ReactNode, useState } from "react";

import { m as resolveNow, useFormattingLocale, useMessages } from "../../i18n/messages.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { copyText, showAlert } from "../../ui/uikit.ts";
import { ENVIRONMENT_MACHINE_SYMBOLS } from "../home/ThreadListRow.tsx";
import { ActionRow, SettingsPage, StatusRow } from "./controls.tsx";

export function useDiagnosticsText(): DiagnosticsText {
  return { resolve: useMessages(), locale: useFormattingLocale() };
}

/** A page of what a server reports, read again by pulling down. */
export function DiagnosticsPage(props: {
  readonly title: string;
  /** The environment a page is about, when it is about one. */
  readonly subtitle?: string | undefined;
  readonly filters?: ComponentProps<typeof NavigationBar>["filters"] | null;
  readonly refreshing: boolean;
  readonly onRefresh: () => void;
  readonly children: ReactNode;
}) {
  return (
    <View layout={{ flex: 1 }}>
      <NavigationBar
        itemStyle="standard"
        title={{
          text: props.title,
          ...(props.subtitle === undefined ? {} : { subtitle: props.subtitle }),
        }}
        {...(props.filters ? { filters: props.filters } : {})}
      />
      <SettingsPage
        lazy
        refreshControl={{ refreshing: props.refreshing, onRefresh: props.onRefresh }}
      >
        {props.children}
      </SettingsPage>
    </View>
  );
}

async function showDetail({ title, detail, copy }: DiagnosticsRow): Promise<void> {
  const choice = await showAlert(title, detail ?? "", [
    { title: resolveNow(msg("Close")), style: "cancel" },
    ...(copy === undefined ? [] : [{ title: copy.label }]),
  ]);
  if (choice === 1 && copy !== undefined) copyText(copy.text);
}

/** One line of a list. Tapping it shows the rest, or opens what `onPress` leads to. */
export function DiagnosticsListRow(props: {
  readonly row: DiagnosticsRow;
  readonly onPress?: (() => void) | undefined;
}) {
  const { row } = props;
  const open = props.onPress ?? (row.detail === undefined ? undefined : () => void showDetail(row));
  return (
    <StatusRow
      title={row.title}
      {...(row.machine === undefined ? {} : { icon: ENVIRONMENT_MACHINE_SYMBOLS[row.machine] })}
      value={row.value}
      line={row.line}
      {...(row.danger === true ? { lineTone: "danger" as const } : {})}
      {...(open === undefined ? {} : { onPress: open })}
    />
  );
}

/** A list that starts with its first rows, so what is below it stays close. */
export function DiagnosticsListSection(props: {
  readonly section: DiagnosticsSection;
  readonly onPressRow?: (key: string) => void;
  readonly children?: ReactNode;
}) {
  const m = useMessages();
  const [all, setAll] = useState(false);
  const { section, onPressRow } = props;
  const { rows } = section;
  // One more row takes no more room than the button that would show it.
  const long = rows.length > DIAGNOSTICS_ROW_LIMIT + 1;
  return (
    <GroupedSection
      title={section.title}
      {...(section.footer === undefined ? {} : { footer: section.footer })}
    >
      {rows.length === 0 && section.empty !== undefined ? (
        <StatusRow key="empty" title={section.empty} />
      ) : null}
      {(long && !all ? rows.slice(0, DIAGNOSTICS_ROW_LIMIT) : rows).map((row) => (
        <DiagnosticsListRow
          key={row.key}
          row={row}
          onPress={onPressRow && (() => onPressRow(row.key))}
        />
      ))}
      {long ? (
        <ActionRow
          key="all"
          title={all ? m(msg("Show less")) : m(msg`Show all ${{ count: rows.length }}`)}
          onPress={() => setAll(!all)}
        />
      ) : null}
      {props.children}
    </GroupedSection>
  );
}
