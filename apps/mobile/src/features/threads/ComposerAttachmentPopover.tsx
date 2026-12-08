import { useFocusEffect } from "@react-navigation/native";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import {
  Animated,
  Dimensions,
  Easing,
  Keyboard,
  Pressable,
  ScrollView,
  View,
  type ViewInstance,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText } from "../../components/ui/AppText";
import { OverlayPortal } from "../../components/ui/OverlayPortal";
import { useReduceMotionEnabled } from "../../lib/appState";
import { MOBILE_MOTION } from "../../lib/designTokens";
import { deriveMenuHorizontalPlacement } from "../../lib/menu-placement";

interface AttachmentAction {
  readonly id: "camera" | "photos" | "files";
  readonly title: string;
  readonly icon: "camera" | "photo" | "folder";
  readonly pick: () => Promise<void>;
}

interface Frame {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export function ComposerAttachmentPopover(props: {
  readonly label: string;
  readonly actions: readonly AttachmentAction[];
  readonly children: ReactNode;
}) {
  const insets = useSafeAreaInsets();
  const reduceMotion = useReduceMotionEnabled();
  const trigger = useRef<ViewInstance>(null);
  const overlay = useRef<ViewInstance>(null);
  const scope = useRef({ generation: 0, closing: false });
  const [progress] = useState(() => new Animated.Value(0));
  const [anchor, setAnchor] = useState<Frame | null>(null);
  const [frame, setFrame] = useState<Frame | null>(null);
  const animationOptions = { useNativeDriver: true, isInteraction: false };

  const reset = useCallback(() => {
    scope.current.generation += 1;
    scope.current.closing = false;
    progress.stopAnimation();
    setAnchor(null);
    setFrame(null);
  }, [progress]);
  useFocusEffect(useCallback(() => reset, [reset]));
  const isOpen = anchor !== null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- dismisses the menu when its measured anchor moves with the window or keyboard
  useEffect(() => {
    if (!isOpen) return;
    const keyboard = Keyboard.addListener("keyboardWillChangeFrame", reset);
    const dimensions = Dimensions.addEventListener("change", reset);
    return () => {
      keyboard.remove();
      dimensions.remove();
    };
  }, [isOpen, reset]);

  function close(pick?: AttachmentAction["pick"]) {
    if (scope.current.closing) return;
    scope.current.closing = true;
    const generation = ++scope.current.generation;
    Animated.timing(progress, {
      ...animationOptions,
      toValue: 0,
      duration: reduceMotion ? 0 : MOBILE_MOTION.exit,
      easing: Easing.in(Easing.quad),
    }).start(({ finished }) => {
      if (!finished || scope.current.generation !== generation) return;
      scope.current.closing = false;
      setAnchor(null);
      setFrame(null);
      if (pick) {
        requestAnimationFrame(() => {
          if (scope.current.generation === generation) void pick();
        });
      }
    });
  }

  function open() {
    if (anchor !== null) {
      close();
      return;
    }
    const generation = ++scope.current.generation;
    trigger.current?.measureInWindow((x, y, width, height) => {
      if (scope.current.generation !== generation || width <= 0 || height <= 0) return;
      progress.setValue(0);
      setAnchor({ x, y, width, height });
    });
  }

  function measureOverlay() {
    const generation = scope.current.generation;
    overlay.current?.measureInWindow((x, y, width, height) => {
      if (scope.current.generation !== generation || scope.current.closing) return;
      setFrame({ x, y, width, height });
      Animated.timing(progress, {
        ...animationOptions,
        toValue: 1,
        duration: reduceMotion ? 0 : MOBILE_MOTION.enter,
        easing: Easing.out(Easing.cubic),
      }).start();
    });
  }

  const placement =
    anchor && frame
      ? deriveMenuHorizontalPlacement({
          anchorX: anchor.x - frame.x,
          anchorWidth: anchor.width,
          overlayWidth: frame.width,
          desiredWidth: 200,
          margin: Math.max(12, insets.left, insets.right),
          hinge: null,
        })
      : null;
  const anchorTop = anchor && frame ? anchor.y - frame.y : 0;

  return (
    <>
      <Pressable
        ref={trigger}
        accessibilityRole="button"
        accessibilityLabel={props.label}
        accessibilityState={{ expanded: anchor !== null }}
        className="size-[44px] shrink-0 items-center justify-center rounded-full active:opacity-70"
        onPress={open}
      >
        {props.children}
      </Pressable>
      {anchor && (
        <OverlayPortal modal>
          <View
            ref={overlay}
            collapsable={false}
            className="absolute inset-0"
            onLayout={measureOverlay}
          >
            <Pressable
              accessible={false}
              importantForAccessibility="no"
              className="absolute inset-0"
              onPress={() => close()}
            />
            {placement && frame && (
              <Animated.View
                onAccessibilityEscape={() => close()}
                className="absolute overflow-hidden rounded-2xl border border-border bg-card-alt shadow-lg"
                style={{
                  ...placement,
                  bottom: frame.height - anchorTop + 6,
                  maxHeight: Math.max(0, anchorTop - insets.top - 12),
                  opacity: progress,
                  transformOrigin: "left bottom",
                  transform: [
                    {
                      translateY: progress.interpolate({ inputRange: [0, 1], outputRange: [6, 0] }),
                    },
                    { scale: progress.interpolate({ inputRange: [0, 1], outputRange: [0.94, 1] }) },
                  ],
                }}
              >
                <ScrollView
                  bounces={false}
                  keyboardShouldPersistTaps="always"
                  contentContainerClassName="py-1"
                  style={{ flexGrow: 0 }}
                >
                  {props.actions.map((action) => (
                    <Pressable
                      key={action.id}
                      accessibilityRole="button"
                      className="min-h-[44px] flex-row items-center gap-3 px-4 py-2 active:bg-accent"
                      onPress={() => close(action.pick)}
                    >
                      <SymbolView name={action.icon} size={18} tintColorClassName="accent-icon" />
                      <AppText className="shrink text-base text-foreground">{action.title}</AppText>
                    </Pressable>
                  ))}
                </ScrollView>
              </Animated.View>
            )}
          </View>
        </OverlayPortal>
      )}
    </>
  );
}
