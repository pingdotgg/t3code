import { ENVIRONMENT_MACHINE_KIND_LABELS } from "@t3tools/client-runtime/environment-identity";
import type { EnvironmentStatusLine } from "@t3tools/client-runtime/environment-page";
import {
  ENVIRONMENT_MACHINE_KINDS,
  ENVIRONMENT_NAME_MAX_LENGTH,
  type EnvironmentMachineKind,
} from "@t3tools/contracts/environment";
import { useGT, useMessages } from "gt-react-native";
import type { ReactNode } from "react";
import { Pressable, View } from "react-native";

import { EnvironmentMachineSymbol } from "../../components/EnvironmentMachineSymbol";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { ROW_TONE_CLASS_NAMES } from "../../components/ui/ListRowLayout";
import { cn } from "../../lib/cn";

/** The machine on top of its page: its icon and name, both changed right where they are. */
export function EnvironmentHeader(props: {
  readonly label: string;
  readonly kind: EnvironmentMachineKind;
  readonly dimmed: boolean;
  readonly line: EnvironmentStatusLine;
  /** The name being typed, or null while it only shows. */
  readonly name: string | null;
  readonly saving: boolean;
  readonly onRename: (() => void) | undefined;
  readonly onChangeName: (name: string) => void;
  readonly onSubmitName: () => void;
  readonly pickingIcon: boolean;
  readonly onPressIcon: (() => void) | undefined;
  readonly onPickIcon: (kind: EnvironmentMachineKind) => void;
}) {
  const gt = useGT();
  const { label, line, name } = props;
  const editable = props.onRename !== undefined || props.onPressIcon !== undefined;
  return (
    <View className="items-center gap-1 pt-2">
      <Tappable
        label={gt`Change icon`}
        onPress={props.onPressIcon}
        className="h-[78px] w-20 items-center"
      >
        <View
          className={cn(
            "size-[72px] items-center justify-center rounded-[18px] border-continuous",
            props.pickingIcon ? "bg-subtle-strong" : "bg-grouped-card",
            props.dimmed && "opacity-50",
          )}
        >
          <EnvironmentMachineSymbol
            kind={props.kind}
            size={34}
            tintColorClassName="accent-foreground"
          />
        </View>
        {editable ? (
          <View className="absolute bottom-0 right-0 size-[26px] items-center justify-center rounded-full bg-subtle-strong">
            <SymbolView
              name="pencil"
              size={13}
              tintColorClassName="accent-foreground"
              type="monochrome"
            />
          </View>
        ) : null}
      </Tappable>
      {props.pickingIcon ? <IconPicker selected={props.kind} onPick={props.onPickIcon} /> : null}
      {name === null ? (
        <Tappable
          label={gt`Rename ${{ environment: label }}`}
          onPress={props.onRename}
          className="min-h-11 max-w-full justify-center"
        >
          <Text
            accessibilityRole="header"
            className="text-center text-2xl font-t3-bold text-foreground"
            numberOfLines={1}
          >
            {label}
          </Text>
        </Tappable>
      ) : (
        <AppTextInput
          autoFocus
          accessibilityLabel={gt`Name`}
          value={name}
          // An empty name gives the environment its machine's name back.
          placeholder={gt`Machine name`}
          maxLength={ENVIRONMENT_NAME_MAX_LENGTH}
          editable={!props.saving}
          selectTextOnFocus
          returnKeyType="done"
          onChangeText={props.onChangeName}
          onSubmitEditing={props.onSubmitName}
          className="mx-8 self-stretch rounded-[14px] border-0 bg-grouped-card py-2 text-center text-xl font-t3-bold"
        />
      )}
      <Text
        textRole="footnote"
        numberOfLines={1}
        className={cn(
          "max-w-full text-center",
          ROW_TONE_CLASS_NAMES[name === null ? line.tone : "muted"],
        )}
      >
        {name === null ? line.text : gt`Shown on all your devices`}
      </Text>
    </View>
  );
}

function Tappable(props: {
  readonly label: string;
  readonly onPress: (() => void) | undefined;
  readonly className: string;
  readonly children: ReactNode;
}) {
  return props.onPress === undefined ? (
    <View className={props.className}>{props.children}</View>
  ) : (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.label}
      onPress={props.onPress}
      className={cn(props.className, "active:opacity-70")}
    >
      {props.children}
    </Pressable>
  );
}

/** Every kind at once, since an icon is chosen by looking. One tap saves. */
function IconPicker(props: {
  readonly selected: EnvironmentMachineKind;
  readonly onPick: (kind: EnvironmentMachineKind) => void;
}) {
  const m = useMessages();
  return (
    <View
      accessibilityRole="radiogroup"
      className="mb-2 mt-1.5 flex-row flex-wrap self-stretch rounded-[22px] border-continuous bg-grouped-card p-2.5"
    >
      {ENVIRONMENT_MACHINE_KINDS.map((kind) => {
        const selected = kind === props.selected;
        const label = m(ENVIRONMENT_MACHINE_KIND_LABELS[kind]);
        return (
          <Pressable
            key={kind}
            accessibilityRole="radio"
            accessibilityLabel={label}
            accessibilityState={{ checked: selected }}
            onPress={() => props.onPick(kind)}
            className={cn(
              "h-[72px] w-1/4 items-center justify-center gap-1.5 rounded-[14px] active:opacity-70",
              selected && "bg-subtle-strong",
            )}
          >
            <EnvironmentMachineSymbol
              kind={kind}
              size={24}
              tintColorClassName={selected ? "accent-primary-text" : "accent-foreground"}
            />
            <Text
              className={cn("text-2xs", selected ? "text-primary-text" : "text-foreground-muted")}
              numberOfLines={1}
            >
              {label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}
