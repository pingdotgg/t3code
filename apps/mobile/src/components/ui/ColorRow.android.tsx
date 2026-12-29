import {
  canBecomeHexColor,
  COLOR_SWATCH_ROWS,
  shortHexColor,
  typedHexColor,
} from "@t3tools/client-runtime/color-picker";
import { useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import { Keyboard, Pressable, View } from "react-native";

import { cn } from "../../lib/cn";
import { AppText } from "./AppText";
import type { ColorRowProps } from "./ColorRow.types";
import { ListActionRow } from "./ListActionRow";
import { ListInputRow } from "./ListInputRow";
import { ListSection } from "./ListSection";
import { RowPressable } from "./RowPressable";
import { Sheet } from "./Sheet";
import { SheetFormScrollView } from "./SheetFormScrollView";

export type { ColorRowProps } from "./ColorRow.types";

/** A color as a round well. Android has no color picker, so a tap opens a sheet of swatches. */
export function ColorRow(props: ColorRowProps) {
  const gt = useGT();
  const { label, value, disabled = false } = props;
  const [open, setOpen] = useState(false);
  /** What the sheet settled on, until that is saved. */
  const [picked, setPicked] = useState<{ readonly color: string | undefined } | null>(null);
  const color = picked === null ? value : picked.color;
  const save = async () => {
    setOpen(false);
    if (picked !== null && picked.color !== value) await props.onPick(picked.color);
    setPicked(null);
  };
  const text =
    color === undefined
      ? gt({ context: "the color when none is chosen" })`Default`
      : props.showsValue
        ? color
        : null;
  return (
    <>
      <RowPressable
        accessibilityRole="button"
        accessibilityLabel={`${label}, ${text ?? color}`}
        accessibilityState={{ disabled }}
        disabled={disabled}
        onPress={() => {
          Keyboard.dismiss();
          setOpen(true);
        }}
        className="bg-grouped-card"
      >
        <View className={cn("min-h-14 flex-row items-center gap-3 px-4", disabled && "opacity-45")}>
          <AppText textRole="body" numberOfLines={1} className="min-w-0 flex-1 text-foreground">
            {label}
          </AppText>
          {text === null ? null : (
            <AppText textRole="footnote" className="text-foreground-muted">
              {text}
            </AppText>
          )}
          {color === undefined ? null : (
            <View
              className="size-7 rounded-full border border-border"
              style={{ backgroundColor: color }}
            />
          )}
        </View>
      </RowPressable>
      {open ? (
        <ColorSheet
          title={label}
          value={value}
          canClear={props.canClear === true}
          onChange={(next) => setPicked({ color: next })}
          onClose={() => void save()}
        />
      ) : null}
    </>
  );
}

function ColorSheet(props: {
  readonly title: string;
  readonly value: string | undefined;
  readonly canClear: boolean;
  readonly onChange: (color: string | undefined) => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const [text, setText] = useState(props.value ?? "");
  const [open, setOpen] = useState(true);
  const closing = useRef(false);
  const selected = typedHexColor(text);
  const pick = (color: string | undefined) => {
    if (closing.current) return;
    closing.current = true;
    props.onChange(color);
    setOpen(false);
  };
  return (
    <Sheet title={props.title} open={open} onClose={props.onClose}>
      <SheetFormScrollView>
        <View>
          {COLOR_SWATCH_ROWS.map((swatches) => (
            <View key={swatches[0]?.color} className="flex-row justify-between">
              {swatches.map(({ color, label }) => (
                <Pressable
                  key={color}
                  accessibilityRole="button"
                  accessibilityLabel={m(label)}
                  accessibilityState={{ selected: selected === color }}
                  onPress={() => pick(color)}
                  className="size-12 items-center justify-center active:opacity-60"
                >
                  <View
                    className="size-10 items-center justify-center rounded-full"
                    style={{ borderColor: color, borderWidth: selected === color ? 2 : 0 }}
                  >
                    <View className="size-8 rounded-full" style={{ backgroundColor: color }} />
                  </View>
                </Pressable>
              ))}
            </View>
          ))}
        </View>
        <ListSection
          separated
          problem={
            canBecomeHexColor(text)
              ? undefined
              : gt`Enter a color as six hex digits, such as ${{ example: "#2563eb" }}.`
          }
        >
          <ListInputRow
            label={gt`Hex color`}
            placeholder="#2563eb"
            value={text}
            keyboard="verbatim"
            returnKeyType="done"
            onChangeText={(next) => {
              setText(next);
              props.onChange(typedHexColor(next) ?? shortHexColor(next) ?? props.value);
            }}
          />
          {props.canClear && props.value !== undefined ? (
            <ListActionRow
              icon="arrow.uturn.backward"
              label={gt`Use default`}
              onPress={() => pick(undefined)}
            />
          ) : null}
        </ListSection>
      </SheetFormScrollView>
    </Sheet>
  );
}
