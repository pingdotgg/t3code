import { type EnvironmentPresentation } from "@t3tools/client-runtime/connection";
import { ENVIRONMENT_MACHINE_KIND_LABELS } from "@t3tools/client-runtime/environment-identity";
import type {
  EnvironmentStatusLine,
  EnvironmentTone,
} from "@t3tools/client-runtime/environment-page";
import { MACHINE_SYMBOLS } from "@t3tools/client-runtime/machine-symbols";
import {
  ENVIRONMENT_MACHINE_KINDS,
  type EnvironmentMachineKind,
} from "@t3tools/contracts/environment";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import { msg } from "gt-i18n";
import { Text, TextInput, View } from "nitro-ui-renderer";
import { useLayoutEffect, useRef } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { type Theme, useTheme } from "../../ui/theme.ts";
import { useTextRoles } from "../../ui/typography.ts";

export function toneColor(theme: Theme, tone: EnvironmentTone): string {
  switch (tone) {
    case "good":
      return theme.online;
    case "danger":
      return theme.danger;
    case "warning":
      return theme.warningForeground;
    case "muted":
      return theme.muted;
  }
}

/** The machine on top of its page: its icon and name, both changed right where they are. */
export function EnvironmentHeader(props: {
  readonly presentation: EnvironmentPresentation;
  readonly line: EnvironmentStatusLine;
  /** The name being typed, or null while it only shows. */
  readonly name: string | null;
  readonly onRename: (() => void) | undefined;
  readonly onChangeName: (name: string) => void;
  readonly pickingIcon: boolean;
  readonly onPressIcon: (() => void) | undefined;
  readonly onPickIcon: (kind: EnvironmentMachineKind) => void;
}) {
  const m = useMessages();
  const theme = useTheme();
  const size = useTextRoles();
  const { entry, serverConfig } = props.presentation;
  const { label } = entry.target;
  const kind = resolveEnvironmentMachineKind(serverConfig);
  const { name, line } = props;
  const editable = props.onRename !== undefined || props.onPressIcon !== undefined;
  const icon = (
    <>
      <View
        layout={{ width: 72, height: 72, alignItems: "center", justifyContent: "center" }}
        style={{
          background: props.pickingIcon ? theme.subtleStrong : theme.groupedCard,
          cornerRadius: 18,
          opacity: entry.enabled ? 1 : 0.5,
        }}
      >
        <Icon name={MACHINE_SYMBOLS[kind]} size={34} color={theme.foreground} />
      </View>
      {editable ? (
        <View
          layout={{
            position: "absolute",
            right: 0,
            bottom: 0,
            width: 26,
            height: 26,
            alignItems: "center",
            justifyContent: "center",
          }}
          style={{ background: theme.subtleStrong, cornerRadius: 13 }}
        >
          <Icon name="pencil" size={13} color={theme.foreground} />
        </View>
      ) : null}
    </>
  );
  const nameText = (
    <Text
      fontSize={26}
      fontWeight="bold"
      color={theme.foreground}
      numberOfLines={1}
      ellipsizeMode="tail"
    >
      {label}
    </Text>
  );
  return (
    <View layout={{ alignItems: "center", gap: 4, paddingTop: 8 }}>
      {props.onPressIcon === undefined ? (
        <View layout={{ width: 80, height: 78, alignItems: "center" }}>{icon}</View>
      ) : (
        <Pressable
          onPress={props.onPressIcon}
          accessibilityTitle={m(msg("Change icon"))}
          layout={{ width: 80, height: 78, alignItems: "center" }}
        >
          {icon}
        </Pressable>
      )}
      {props.pickingIcon ? <IconPicker selected={kind} onPick={props.onPickIcon} /> : null}
      {name !== null ? (
        <NameField label={label} value={name} onChange={props.onChangeName} />
      ) : props.onRename === undefined ? (
        nameText
      ) : (
        <Pressable
          onPress={props.onRename}
          accessibilityTitle={m(msg`Rename ${{ environment: label }}`)}
          layout={{ minHeight: 40, justifyContent: "center", maxWidth: "100%" }}
        >
          {nameText}
        </Pressable>
      )}
      <Text
        fontSize={size("footnote")}
        color={name === null ? toneColor(theme, line.tone) : theme.muted}
        numberOfLines={1}
        ellipsizeMode="tail"
      >
        {name === null ? line.text : m(msg("Shown on all your devices"))}
      </Text>
    </View>
  );
}

function NameField(props: {
  readonly label: string;
  readonly value: string;
  readonly onChange: (name: string) => void;
}) {
  const m = useMessages();
  const theme = useTheme();
  const focus = useRef<(() => void) | null>(null);
  useLayoutEffect(() => focus.current?.(), []);
  return (
    <View
      layout={{
        alignSelf: "stretch",
        marginLeft: 32,
        marginRight: 32,
        paddingLeft: 14,
        paddingRight: 14,
      }}
      style={{ background: theme.groupedCard, cornerRadius: 14 }}
    >
      <TextInput
        ref={(view) => {
          focus.current = view === null ? null : () => void view.focus();
        }}
        defaultValue={props.value}
        // An empty name gives the environment its machine's name back.
        placeholder={m(msg("Machine name"))}
        onTextChanged={({ text }) => props.onChange(text)}
        layout={{ height: 46 }}
      />
    </View>
  );
}

const COLUMNS = 4;

/** Every kind at once, since an icon is chosen by looking. One tap saves. */
function IconPicker(props: {
  readonly selected: EnvironmentMachineKind;
  readonly onPick: (kind: EnvironmentMachineKind) => void;
}) {
  const m = useMessages();
  const theme = useTheme();
  return (
    <View
      layout={{
        alignSelf: "stretch",
        flexDirection: "row",
        flexWrap: "wrap",
        padding: 10,
        marginTop: 6,
        marginBottom: 8,
      }}
      style={{ background: theme.groupedCard, cornerRadius: 22 }}
    >
      {ENVIRONMENT_MACHINE_KINDS.map((kind) => {
        const selected = kind === props.selected;
        const color = selected ? theme.primaryText : theme.foreground;
        const label = m(ENVIRONMENT_MACHINE_KIND_LABELS[kind]);
        return (
          <Pressable
            key={kind}
            onPress={() => props.onPick(kind)}
            accessibilityTitle={selected ? m(msg`${{ title: label }} (selected)`) : label}
            layout={{
              width: `${100 / COLUMNS}%`,
              height: 72,
              alignItems: "center",
              justifyContent: "center",
              gap: 6,
            }}
            style={{ cornerRadius: 14, ...(selected ? { background: theme.subtleStrong } : {}) }}
          >
            <Icon name={MACHINE_SYMBOLS[kind]} size={24} color={color} />
            <Text fontSize={11} color={selected ? color : theme.muted} numberOfLines={1}>
              {label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}
