import {
  KIN_PEOPLE_PICKER,
  kinPeoplePicker,
  type KinPeoplePickerRow,
} from "@t3tools/client-runtime/kin/kinWorkList";
import { useRef, useState } from "react";
import { Platform, type TextInputInstance, View } from "react-native";
import { useResolveClassNames } from "uniwind";

import { SymbolView } from "../../../components/ui/AppSymbol";
import { AppText as Text } from "../../../components/ui/AppText";
import { ListChoiceRow } from "../../../components/ui/ListChoiceRow";
import { ListRowLayout } from "../../../components/ui/ListRowLayout";
import { ListSection } from "../../../components/ui/ListSection";
import { RowPressable } from "../../../components/ui/RowPressable";
import { SearchField } from "../../../components/ui/SearchField";
import { cn } from "../../../lib/cn";
import { KinAvatar } from "./KinAvatar";

type PickerInput = Omit<Parameters<typeof kinPeoplePicker>[0], "query">;

/**
 * The one picker for a person or an agent, on the phone: search at the top, then Suggested,
 * Agents with what each does when given the work, then everyone else A to Z. Give this to, With,
 * a project's people and lead, and New task's "Someone else…" all open it.
 */
export function KinPeoplePicker(
  props: PickerInput & {
    /** Ticks several before saving, instead of one press picking. */
    readonly several?: boolean;
    /** Keys ticked or chosen. */
    readonly picked: ReadonlyArray<string>;
    /** The one being saved: every other row waits for the host's answer. */
    readonly busy?: string | null;
    readonly disabled?: boolean;
    /** Every row but the picked ones is off, as when a task has as many on it as it takes. */
    readonly full?: boolean;
    readonly onPress: (row: KinPeoplePickerRow) => void;
  },
) {
  const [query, setQuery] = useState("");
  const input = useRef<TextInputInstance>(null);
  const view = kinPeoplePicker({ ...props, query });
  const groups = [
    { title: KIN_PEOPLE_PICKER.suggested, rows: view.suggested },
    { title: KIN_PEOPLE_PICKER.agents, rows: view.agents },
    { title: view.everyoneTitle, rows: view.everyone },
  ].filter((group) => group.rows.length > 0);
  return (
    <View className="gap-5">
      <SearchField
        inputRef={input}
        autoFocus={false}
        accessibilityLabel={KIN_PEOPLE_PICKER.search}
        clearAccessibilityLabel="Clear search"
        placeholder={KIN_PEOPLE_PICKER.search}
        value={query}
        onChangeText={setQuery}
      />
      {groups.map((group) => (
        <ListSection key={group.title} title={group.title}>
          {group.rows.map((row, index) => {
            const picked = props.picked.includes(row.key);
            const off =
              props.disabled === true ||
              row.invited === true ||
              (props.full === true && !picked) ||
              (props.busy != null && props.busy !== row.key);
            return props.several ? (
              <KinPickTickRow
                key={row.key}
                row={row}
                ticked={picked}
                separated={index > 0}
                disabled={off}
                onPress={() => props.onPress(row)}
              />
            ) : (
              <ListChoiceRow
                key={row.key}
                label={row.name}
                leading={<KinAvatar avatar={row.avatar} size="mini" />}
                {...(row.line === null ? {} : { description: row.line })}
                selected={row.current || picked}
                separated={index > 0}
                disabled={off}
                onPress={() => {
                  if (!row.current) props.onPress(row);
                }}
              />
            );
          })}
        </ListSection>
      ))}
      {view.empty === null ? null : (
        <Text textRole="body" className="px-2 text-foreground-muted">
          {view.empty}
        </Text>
      )}
    </View>
  );
}

/** One row of a pick of several: a tick that turns on and off, never a radio. */
function KinPickTickRow(props: {
  readonly row: KinPeoplePickerRow;
  readonly ticked: boolean;
  readonly separated: boolean;
  readonly disabled: boolean;
  readonly onPress: () => void;
}) {
  const { row } = props;
  const ripple = useResolveClassNames("bg-subtle-strong");
  return (
    <RowPressable
      accessibilityRole="checkbox"
      accessibilityLabel={row.name}
      accessibilityState={{ checked: props.ticked, disabled: props.disabled }}
      disabled={props.disabled}
      onPress={props.onPress}
      android_ripple={{ color: ripple.backgroundColor }}
      className={cn("bg-grouped-card", props.separated && "border-t border-border-subtle")}
    >
      <ListRowLayout
        label={row.name}
        leading={<KinAvatar avatar={row.avatar} size="mini" />}
        {...(row.line === null ? {} : { description: row.line })}
        disabled={props.disabled}
        accessory={
          <SymbolView
            name={props.ticked ? "checkmark.circle.fill" : "circle"}
            size={Platform.OS === "android" ? 24 : 22}
            tintColorClassName={props.ticked ? "accent-primary-text" : "accent-icon-muted"}
            type="monochrome"
          />
        }
      />
    </RowPressable>
  );
}
