import { useAtomValue } from "@effect/atom-react";
import {
  ICON_PICKER,
  type IconPickerAnchor,
  iconPickerAtom,
  iconPickerFrame,
} from "@t3tools/client-runtime/environment-editing";
import { ENVIRONMENT_MACHINE_KIND_LABELS } from "@t3tools/client-runtime/environment-identity";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import { useMessages } from "gt-react-native";
import { type RefObject, useLayoutEffect, useState } from "react";
import { Pressable, View, type ViewInstance } from "react-native";
import Animated, {
  Easing,
  ReduceMotion,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";

import { EnvironmentMachineSymbol } from "../../components/EnvironmentMachineSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { useHardwareBack } from "../../lib/backHandler";
import { cn } from "../../lib/cn";
import { appAtomRegistry } from "../../state/atom-registry";

const OPENS = {
  duration: ICON_PICKER.openMs,
  easing: Easing.bezier(0.2, 0, 0, 1),
  reduceMotion: ReduceMotion.System,
};
const CLOSES = {
  duration: ICON_PICKER.closeMs,
  easing: Easing.bezier(0.3, 0, 0.8, 0.15),
  reduceMotion: ReduceMotion.System,
};

/**
 * Every kind at once, since an icon is chosen by looking, in a card floating over the page. The
 * system menus can't show a grid with names. One tap saves.
 */
export function EnvironmentIconPicker({
  environmentId,
  selected,
  allowed,
  onPick,
  pageRef,
}: {
  readonly environmentId: EnvironmentId;
  readonly selected: EnvironmentMachineKind;
  readonly allowed: boolean;
  readonly onPick: (kind: EnvironmentMachineKind) => void;
  readonly pageRef: RefObject<ViewInstance | null>;
}) {
  const picker = iconPickerAtom(environmentId);
  const open = useAtomValue(picker);
  const anchor = allowed ? open : null;
  // Drawn until it has faded out.
  const [drawn, setDrawn] = useState<IconPickerAnchor | null>(null);
  if (anchor !== null && anchor !== drawn) setDrawn(anchor);
  const close = () => appAtomRegistry.set(picker, null);
  useHardwareBack(anchor !== null, () => {
    close();
    return true;
  });
  return (
    <View ref={pageRef} collapsable={false} pointerEvents="box-none" className="absolute inset-0">
      {drawn === null ? null : (
        <Popover
          anchor={drawn}
          closing={anchor === null}
          selected={selected}
          setDrawn={setDrawn}
          onClose={close}
          onPick={(kind) => {
            close();
            onPick(kind);
          }}
        />
      )}
    </View>
  );
}

function Popover(props: {
  readonly anchor: IconPickerAnchor;
  readonly closing: boolean;
  readonly selected: EnvironmentMachineKind;
  /** Stable, so a render of the page never starts the animation again. */
  readonly setDrawn: (drawn: null) => void;
  readonly onClose: () => void;
  readonly onPick: (kind: EnvironmentMachineKind) => void;
}) {
  const m = useMessages();
  const { closing, setDrawn } = props;
  const { left, top, width, height, cellWidth } = iconPickerFrame(props.anchor);
  const opacity = useSharedValue(0);
  const scale = useSharedValue<number>(ICON_PICKER.opensFrom);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- runs the native animation as the card opens and closes, and takes the card away after it
  useLayoutEffect(() => {
    opacity.set(withTiming(closing ? 0 : 1, closing ? CLOSES : OPENS));
    scale.set(withTiming(closing ? ICON_PICKER.closesTo : 1, closing ? CLOSES : OPENS));
    if (!closing) return;
    const timer = setTimeout(() => setDrawn(null), ICON_PICKER.closeMs);
    return () => clearTimeout(timer);
  }, [closing, setDrawn, opacity, scale]);
  const animated = useAnimatedStyle(() => ({
    opacity: opacity.get(),
    transform: [{ scale: scale.get() }],
  }));
  return (
    <View className="absolute inset-0" pointerEvents={closing ? "none" : "box-none"}>
      {/* Closes as a finger lands, so a drag that would scroll the page closes it too. */}
      <View
        accessible={false}
        className="absolute inset-0"
        onStartShouldSetResponder={() => true}
        onResponderGrant={props.onClose}
      />
      <Animated.View
        accessibilityRole="radiogroup"
        accessibilityViewIsModal
        className="absolute rounded-[24px] border-continuous bg-card-alt shadow-lg"
        style={[
          {
            left,
            top,
            width,
            height,
            padding: ICON_PICKER.padding,
            gap: ICON_PICKER.rowGap,
            elevation: 8,
            // From the icon above it.
            transformOrigin: "top",
          },
          animated,
        ]}
      >
        {ICON_PICKER.rows.map((kinds) => (
          <View key={kinds[0]} className="flex-row" style={{ height: ICON_PICKER.cellHeight }}>
            {kinds.map((kind) => {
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
                    "h-full items-center justify-center gap-1.5 rounded-[14px] active:opacity-70",
                    selected && "bg-icon-tile",
                  )}
                  style={{ width: cellWidth }}
                >
                  <EnvironmentMachineSymbol
                    kind={kind}
                    size={24}
                    tintColorClassName={selected ? "accent-primary-text" : "accent-foreground"}
                  />
                  <Text
                    className={cn(
                      "text-2xs",
                      selected ? "text-primary-text" : "text-foreground-muted",
                    )}
                    numberOfLines={1}
                  >
                    {label}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        ))}
      </Animated.View>
    </View>
  );
}
