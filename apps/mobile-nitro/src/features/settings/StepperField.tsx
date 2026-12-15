import { msg } from "gt-i18n";
import type { ReactNode } from "react";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { prompt } from "../../ui/uikit.ts";

function clampWholeNumber(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, Math.round(value)));
}

/** A whole-number stepper; tapping the value asks for one, clamped to `min`..`max`. */
export function StepperField(props: {
  readonly value: number;
  readonly min: number;
  readonly max: number;
  readonly label: string;
  readonly promptTitle: string;
  readonly disabled: boolean;
  readonly onValueChange: (value: number) => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const clamp = (value: number) => clampWholeNumber(value, props.min, props.max);
  const canDecrease = !props.disabled && props.value > props.min;
  const canIncrease = !props.disabled && props.value < props.max;
  const enterValue = async () => {
    if (props.disabled) return;
    const raw = await prompt({
      title: props.promptTitle,
      initialValue: String(props.value),
      confirmText: m(msg("Save")),
    });
    if (raw === undefined) return;
    const parsed = Number(raw.trim());
    if (!Number.isFinite(parsed)) return;
    const clamped = clamp(parsed);
    if (clamped !== props.value) props.onValueChange(clamped);
  };
  return (
    <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
      <Pressable
        onPress={() => {
          if (canDecrease) props.onValueChange(clamp(props.value - 1));
        }}
        layout={{ width: 32, height: 32, alignItems: "center", justifyContent: "center" }}
        style={{ background: theme.subtle, cornerRadius: 16, opacity: canDecrease ? 1 : 0.4 }}
      >
        <Icon name="minus" size={14} color={theme.foreground} />
      </Pressable>
      <Pressable
        onPress={() => void enterValue()}
        layout={{
          minWidth: 72,
          height: 32,
          paddingLeft: 10,
          paddingRight: 10,
          alignItems: "center",
          justifyContent: "center",
        }}
        style={{ background: theme.subtle, cornerRadius: 10, opacity: props.disabled ? 0.5 : 1 }}
      >
        <Text fontSize={15} fontWeight="medium" color={theme.foreground}>
          {props.label}
        </Text>
      </Pressable>
      <Pressable
        onPress={() => {
          if (canIncrease) props.onValueChange(clamp(props.value + 1));
        }}
        layout={{ width: 32, height: 32, alignItems: "center", justifyContent: "center" }}
        style={{ background: theme.subtle, cornerRadius: 16, opacity: canIncrease ? 1 : 0.4 }}
      >
        <Icon name="plus" size={14} color={theme.foreground} />
      </Pressable>
    </View>
  );
}

/** A settings row with a title on the left and a stepper on the right. */
export function StepperRow(props: { readonly title: string; readonly children: ReactNode }) {
  const theme = useTheme();
  return (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 12,
        minHeight: 52,
        paddingLeft: 18,
        paddingRight: 18,
        paddingTop: 8,
        paddingBottom: 8,
      }}
    >
      <Text fontSize={17} color={theme.foreground} numberOfLines={2} layout={{ flex: 1 }}>
        {props.title}
      </Text>
      {props.children}
    </View>
  );
}
