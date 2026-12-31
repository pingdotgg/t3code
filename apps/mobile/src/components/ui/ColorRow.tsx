import { ColorPicker } from "@expo/ui/swift-ui";
import { accessibilityLabel, disabled as disabledModifier } from "@expo/ui/swift-ui/modifiers";
import { useGT } from "gt-react-native";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { Pressable, View } from "react-native";

import { cn } from "../../lib/cn";
import { SymbolView } from "./AppSymbol";
import { AppText } from "./AppText";
import type { ColorRowProps } from "./ColorRow.types";
import { NativeThemeHost } from "./NativeThemeHost";

export type { ColorRowProps } from "./ColorRow.types";

/**
 * SwiftUI does not tell when its picker closes, so a color counts once it rests for a while: long
 * enough to save rarely, or short enough for a form that is saved right after.
 */
const settleMs = (saves: boolean) => (saves ? 1000 : 150);

/** A color with SwiftUI's color well, which opens the system's picker. */
export function ColorRow(props: ColorRowProps) {
  const gt = useGT();
  const { label, value, disabled = false } = props;
  const [picked, setPicked] = useState<string | null>(null);
  // The well keeps its own color while one is being picked: setting it would fight the drag.
  const [wellColor, setWellColor] = useState(value);
  if (picked === null && wellColor !== value) setWellColor(value);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const last = useRef<string | null>(null);

  const saving = useRef(false);
  const save = useEffectEvent(async () => {
    timer.current = null;
    // The save under way takes the color that rested meanwhile, once it is done.
    if (saving.current) return;
    saving.current = true;
    let current: string | undefined | null = value;
    while (last.current !== null && timer.current === null) {
      const color = last.current;
      last.current = null;
      // The well only follows a color that changes, so it needs this one to go back from if refused.
      setWellColor(color);
      if (color !== current) await props.onPick(color);
      // Unknown from here: that save may have been refused.
      current = null;
    }
    saving.current = false;
    if (last.current === null) setPicked(null);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- saves a color that has not rested yet when the page closes
  useEffect(
    () => () => {
      if (timer.current !== null) clearTimeout(timer.current);
      void save();
    },
    [],
  );
  const pick = (next: string) => {
    const color = next.slice(0, 7).toLowerCase();
    last.current = color;
    setPicked(color);
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = setTimeout(() => void save(), settleMs(props.saves === true));
  };
  const clear = () => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
    last.current = null;
    setPicked(null);
    void props.onPick(undefined);
  };

  const color = picked ?? value;
  const text =
    color === undefined
      ? gt({ context: "the color when none is chosen" })`Default`
      : props.showsValue
        ? color
        : null;
  return (
    <View className={cn("min-h-14 flex-row items-center gap-3 px-4", disabled && "opacity-45")}>
      <AppText textRole="body" numberOfLines={1} className="min-w-0 flex-1 text-foreground">
        {label}
      </AppText>
      {text === null ? null : (
        <AppText textRole="footnote" className="text-foreground-muted">
          {text}
        </AppText>
      )}
      {props.canClear && color !== undefined && !disabled ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Use default`}
          onPress={clear}
          className="-mr-3 size-11 items-center justify-center active:opacity-60"
        >
          <SymbolView
            name="xmark.circle.fill"
            size={18}
            tintColorClassName="accent-icon-subtle"
            type="monochrome"
          />
        </Pressable>
      ) : null}
      <NativeThemeHost alignment="trailing" style={{ width: 44, height: 44 }}>
        <ColorPicker
          selection={wellColor ?? null}
          supportsOpacity={false}
          onSelectionChange={pick}
          modifiers={[
            accessibilityLabel(text === null ? `${label}, ${color}` : `${label}, ${text}`),
            disabledModifier(disabled && picked === null),
          ]}
        />
      </NativeThemeHost>
    </View>
  );
}
