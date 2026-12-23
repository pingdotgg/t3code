import { Button, HStack, Picker, Popover, Spacer, Text, VStack } from "@expo/ui/swift-ui";
import {
  accessibilityLabel,
  buttonBorderShape,
  buttonStyle,
  disabled,
  font,
  foregroundStyle,
  frame,
  labelStyle,
  padding,
  pickerStyle,
  presentationBackground,
  tag,
  tint,
} from "@expo/ui/swift-ui/modifiers";
import { useGT } from "gt-react-native";
import { useState } from "react";

import { NativeThemeHost } from "./NativeThemeHost";
import { useControlTheme } from "./useControlTheme";
import type { NumberFieldProps } from "./NumberField.types";

export function NumberField(props: NumberFieldProps) {
  const gt = useGT();
  const { colors, fontSize } = useControlTheme();
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(props.value);
  const step = props.step ?? 1;
  const values = Array.from(
    { length: Math.floor((props.max - props.min) / step) + 1 },
    (_, index) => props.min + index * step,
  );
  const format = props.formatValue ?? ((value: number) => `${value}${props.unit ?? ""}`);
  if (!values.includes(draft)) values.push(draft);
  values.sort((a, b) => a - b);
  return (
    <NativeThemeHost matchContents>
      <Popover isPresented={open} onIsPresentedChange={setOpen}>
        <Popover.Trigger>
          <Button
            onPress={() => {
              if (props.disabled) return;
              setDraft(props.value);
              setOpen(true);
            }}
            modifiers={[
              buttonStyle("bordered"),
              disabled(props.disabled),
              accessibilityLabel(`${props.label}: ${format(props.value)}`),
              frame({ minWidth: 64, minHeight: 44 }),
              foregroundStyle(colors["--color-primary-text"]),
              font({ size: fontSize }),
            ]}
          >
            <Text>{`${props.value}${props.unit ?? ""}`}</Text>
          </Button>
        </Popover.Trigger>
        <Popover.Content>
          <VStack
            modifiers={[
              padding({ all: 12 }),
              frame({ width: 240 }),
              presentationBackground(colors["--color-sheet-solid"]),
            ]}
          >
            <Picker
              label={props.label}
              selection={draft}
              onSelectionChange={setDraft}
              modifiers={[pickerStyle("wheel"), frame({ height: 180 })]}
            >
              {values.map((value) => (
                <Text
                  key={value}
                  modifiers={[tag(value), foregroundStyle(colors["--color-foreground"])]}
                >
                  {format(value)}
                </Text>
              ))}
            </Picker>
            <HStack>
              <Button
                label={gt`Cancel`}
                systemImage="xmark"
                onPress={() => setOpen(false)}
                modifiers={[
                  labelStyle("iconOnly"),
                  buttonStyle("bordered"),
                  buttonBorderShape("circle"),
                  tint(colors["--color-foreground"]),
                ]}
              />
              <Spacer />
              <Button
                label={gt`Done`}
                systemImage="checkmark"
                onPress={() => {
                  setOpen(false);
                  if (!props.disabled && draft !== props.value) props.onValueChange(draft);
                }}
                modifiers={[
                  labelStyle("iconOnly"),
                  buttonStyle("borderedProminent"),
                  buttonBorderShape("circle"),
                  tint(colors["--color-prominent-action"]),
                  foregroundStyle(colors["--color-prominent-action-foreground"]),
                ]}
              />
            </HStack>
          </VStack>
        </Popover.Content>
      </Popover>
    </NativeThemeHost>
  );
}

export type { NumberFieldProps } from "./NumberField.types";
