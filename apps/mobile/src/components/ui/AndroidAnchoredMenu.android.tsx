import type { MenuAction, MenuComponentProps } from "@react-native-menu/menu";
import { cloneElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { use, useCallback, useRef, useState } from "react";
import type {
  AccessibilityProps,
  PressableProps,
  StyleProp,
  ViewInstance,
  ViewStyle,
} from "react-native";
import { Pressable, ScrollView, View } from "react-native";
import { useKeyboardState } from "react-native-keyboard-controller";

import { useHardwareBack } from "../../lib/backHandler";
import {
  deriveMenuHorizontalPlacement,
  deriveMenuVerticalPlacement,
} from "../../lib/menu-placement";
import { WindowHingeContext } from "../../native/window-hinge-context";
import { OverlayPortal } from "./OverlayPortal";
import { useAndroidControlSizing } from "./useAndroidControlSizing";
import { MenuPopup } from "./MenuPopup";

const SCREEN_MARGIN = 12;
const ANCHOR_GAP = 6;
// Keyed by a per-instance object so callback refs never trigger a mount-time re-render and
// `open` can pass through render-prop children without tripping React Compiler's ref-in-render check.
const anchorNodes = new WeakMap<object, ViewInstance>();

// Freeze anchor coordinates at opening so keyboard and screen reflows cannot flip menu direction.
type AnchorRect = {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
};

type OverlayFrame = {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
};

export type AndroidAnchoredMenuProps = {
  readonly actions: readonly MenuAction[];
  readonly title?: string;
  readonly onPressAction?: MenuComponentProps["onPressAction"];
  readonly accessibilityLabel?: AccessibilityProps["accessibilityLabel"];
  readonly accessibilityHint?: AccessibilityProps["accessibilityHint"];
  readonly accessibilityState?: AccessibilityProps["accessibilityState"];
  readonly hitSlop?: PressableProps["hitSlop"];
  readonly className?: string;
  readonly style?: StyleProp<ViewStyle>;
  readonly children: ReactNode | ((open: () => void) => ReactNode);
};

type TriggerAccessibilityProps = {
  readonly accessible?: boolean;
  readonly accessibilityRole?: AccessibilityProps["accessibilityRole"];
  readonly accessibilityLabel?: AccessibilityProps["accessibilityLabel"];
  readonly accessibilityHint?: AccessibilityProps["accessibilityHint"];
  readonly accessibilityState?: AccessibilityProps["accessibilityState"];
  readonly importantForAccessibility?: AccessibilityProps["importantForAccessibility"];
  readonly hitSlop?: PressableProps["hitSlop"];
  readonly disabled?: boolean;
  readonly children?: ReactNode;
};

function stripTriggerAccessibility(node: ReactNode, depth = 0): ReactNode {
  if (depth >= 3) return node;
  if (Array.isArray(node)) {
    let changed = false;
    const next = node.map((child) => {
      const stripped = stripTriggerAccessibility(child, depth);
      if (stripped !== child) changed = true;
      return stripped;
    });
    return changed ? next : node;
  }
  if (!isValidElement(node)) return node;
  const element = node as ReactElement<TriggerAccessibilityProps>;
  const { accessibilityRole, accessibilityLabel, accessibilityHint, accessibilityState } =
    element.props;
  if (
    accessibilityRole !== undefined ||
    accessibilityLabel !== undefined ||
    accessibilityHint !== undefined ||
    accessibilityState !== undefined
  ) {
    return cloneElement(element, {
      accessible: false,
      accessibilityRole: undefined,
      accessibilityLabel: undefined,
      accessibilityHint: undefined,
      accessibilityState: undefined,
      importantForAccessibility: "no-hide-descendants",
    });
  }
  if (element.props.children !== undefined) {
    const nextChild = stripTriggerAccessibility(element.props.children, depth + 1);
    if (nextChild !== element.props.children) {
      return cloneElement(element, undefined, nextChild);
    }
  }
  return node;
}

function extractTriggerAccessibility(
  node: ReactNode,
  depth = 0,
  acc: {
    accessibilityLabel?: AccessibilityProps["accessibilityLabel"];
    accessibilityHint?: AccessibilityProps["accessibilityHint"];
    accessibilityState?: AccessibilityProps["accessibilityState"];
    hitSlop?: PressableProps["hitSlop"];
  } = {},
): TriggerAccessibilityProps {
  if (depth >= 3) return acc;
  if (Array.isArray(node)) {
    for (const child of node) {
      extractTriggerAccessibility(child, depth, acc);
    }
    return acc;
  }
  if (!isValidElement(node)) return acc;
  const element = node as ReactElement<TriggerAccessibilityProps>;
  const { accessibilityLabel, accessibilityHint, accessibilityState, hitSlop, disabled } =
    element.props;
  if (acc.accessibilityLabel === undefined && accessibilityLabel !== undefined) {
    acc.accessibilityLabel = accessibilityLabel;
  }
  if (acc.accessibilityHint === undefined && accessibilityHint !== undefined) {
    acc.accessibilityHint = accessibilityHint;
  }
  if (acc.accessibilityState === undefined) {
    const nextState = accessibilityState ?? (disabled !== undefined ? { disabled } : undefined);
    if (nextState !== undefined) acc.accessibilityState = nextState;
  }
  if (acc.hitSlop === undefined && hitSlop !== undefined) {
    acc.hitSlop = hitSlop;
  }
  if (
    acc.accessibilityLabel !== undefined &&
    acc.accessibilityHint !== undefined &&
    acc.accessibilityState !== undefined &&
    acc.hitSlop !== undefined
  ) {
    return acc;
  }
  if (element.props.children !== undefined) {
    extractTriggerAccessibility(element.props.children, depth + 1, acc);
  }
  return acc;
}

function AndroidAnchoredMenuOverlay(props: {
  readonly anchor: AnchorRect;
  readonly actions: readonly MenuAction[];
  readonly title?: string;
  readonly onPressAction?: MenuComponentProps["onPressAction"];
  readonly onClose: () => void;
}) {
  const { scale, menuWidth: desiredMenuWidth, menuItemHeight } = useAndroidControlSizing();
  const [path, setPath] = useState<readonly MenuAction[]>([]);
  const [overlay, setOverlay] = useState<OverlayFrame | null>(null);
  const windowHinge = use(WindowHingeContext);
  const overlayRef = useRef<ViewInstance>(null);

  const keyboardVisible = useKeyboardState((state) => state.isVisible);
  const keyboardHeight = useKeyboardState((state) => state.height);
  const [keyboardWasVisible] = useState(keyboardVisible);

  // Only the in-window (keyboard) presentation needs this; the native popup
  // handles back itself.
  useHardwareBack(keyboardWasVisible, () => {
    if (path.length > 0) {
      setPath((current) => current.slice(0, -1));
    } else {
      props.onClose();
    }
    return true;
  });

  // The in-window menu is pinned to the trigger's spot above the keyboard, which is stale once it hides.
  if (keyboardWasVisible && !keyboardVisible) {
    props.onClose();
    return null;
  }

  const measureOverlay = () => {
    overlayRef.current?.measureInWindow((x, y, width, height) => {
      setOverlay({ x, y, width, height });
    });
  };

  const parent = path[path.length - 1] ?? null;
  const levelActions = (parent?.subactions ?? props.actions).filter(
    (action) => !(action.attributes?.hidden ?? false),
  );

  const local =
    overlay === null
      ? null
      : {
          x: props.anchor.x - overlay.x,
          y: props.anchor.y - overlay.y,
          width: props.anchor.width,
          height: props.anchor.height,
        };
  const { left, width: menuWidth } =
    local === null || overlay === null
      ? { left: 0, width: desiredMenuWidth }
      : deriveMenuHorizontalPlacement({
          anchorX: local.x,
          anchorWidth: local.width,
          overlayWidth: overlay.width,
          desiredWidth: desiredMenuWidth,
          margin: SCREEN_MARGIN,
          hinge: windowHinge && { x: windowHinge.x - overlay.x, width: windowHinge.width },
        });
  const verticalPlacement =
    local === null || overlay === null
      ? null
      : deriveMenuVerticalPlacement({
          anchorY: local.y,
          anchorHeight: local.height,
          overlayHeight: overlay.height,
          // This in-window menu preserves keyboard focus; subtract the IME area so its items remain tappable.
          keyboardInset: keyboardVisible ? keyboardHeight : 0,
          gap: ANCHOR_GAP,
          margin: SCREEN_MARGIN,
          minHeight: 2 * menuItemHeight + 14 * scale,
        });

  const onPressItem = (action: MenuAction) => {
    if ((action.subactions?.length ?? 0) > 0) {
      setPath((current) => [...current, action]);
      return;
    }
    props.onClose();
    if (action.id !== undefined) {
      props.onPressAction?.({
        nativeEvent: { event: action.id },
      } as Parameters<NonNullable<MenuComponentProps["onPressAction"]>>[0]);
    }
  };

  return (
    <OverlayPortal>
      <View
        ref={overlayRef}
        collapsable={false}
        className="absolute inset-0"
        onLayout={measureOverlay}
      >
        <Pressable accessible={false} className="absolute inset-0" onPress={props.onClose} />
        {local === null ? null : !keyboardWasVisible ? (
          <MenuPopup
            // Compose aligns to the trigger's start if it fits; hinge-safe triggers keep menus on their side.
            anchor={windowHinge ? { ...local, x: left, width: menuWidth } : local}
            menuWidth={menuWidth}
            actions={levelActions}
            title={props.title}
            parent={parent}
            onPress={onPressItem}
            onBack={() => setPath((current) => current.slice(0, -1))}
            onClose={props.onClose}
          />
        ) : (
          <View
            // No entering animation: it freezes this frame before the Compose host reports its size.
            className="absolute overflow-hidden bg-card-alt shadow-md"
            style={{
              left,
              width: menuWidth,
              borderRadius: 4 * scale,
              ...verticalPlacement,
            }}
          >
            {/* Compose DropdownMenu takes focus; in-window editor menus preserve the keyboard. */}

            {/* The first item tap must act while the keyboard is open. */}
            <ScrollView
              contentContainerStyle={{ paddingVertical: 7 * scale }}
              bounces={false}
              keyboardShouldPersistTaps="always"
              showsVerticalScrollIndicator={false}
            >
              <MenuPopup
                inline
                anchor={local}
                menuWidth={menuWidth}
                actions={levelActions}
                title={props.title}
                parent={parent}
                onPress={onPressItem}
                onBack={() => setPath((current) => current.slice(0, -1))}
                onClose={props.onClose}
              />
            </ScrollView>
          </View>
        )}
      </View>
    </OverlayPortal>
  );
}

export function AndroidAnchoredMenu(props: AndroidAnchoredMenuProps) {
  const [anchor, setAnchor] = useState<AnchorRect | null>(null);
  const [anchorKey] = useState(() => ({}));

  const attachAnchor = useCallback(
    (node: ViewInstance | null) => {
      if (node === null) {
        anchorNodes.delete(anchorKey);
      } else {
        anchorNodes.set(anchorKey, node);
      }
    },
    [anchorKey],
  );

  const open = useCallback(() => {
    anchorNodes.get(anchorKey)?.measureInWindow((x, y, width, height) => {
      setAnchor({ x, y, width, height });
    });
  }, [anchorKey]);

  const close = useCallback(() => {
    setAnchor(null);
  }, []);

  const triggerAccessibility =
    typeof props.children === "function" ? {} : extractTriggerAccessibility(props.children);
  const triggerLabel =
    props.accessibilityLabel ?? triggerAccessibility.accessibilityLabel ?? props.title;
  const triggerHint = props.accessibilityHint ?? triggerAccessibility.accessibilityHint;
  const triggerState = props.accessibilityState ?? triggerAccessibility.accessibilityState;
  const triggerHitSlop = props.hitSlop ?? triggerAccessibility.hitSlop;

  return (
    <>
      {typeof props.children === "function" ? (
        <View
          ref={attachAnchor}
          collapsable={false}
          className={props.className}
          style={props.style}
        >
          {props.children(open)}
        </View>
      ) : (
        <Pressable
          ref={attachAnchor}
          accessibilityRole="button"
          accessibilityLabel={triggerLabel}
          accessibilityHint={triggerHint}
          accessibilityState={triggerState}
          hitSlop={triggerHitSlop}
          className={props.className}
          collapsable={false}
          style={props.style}
          onPress={open}
        >
          <View
            pointerEvents="none"
            accessible={false}
            importantForAccessibility="no-hide-descendants"
            accessibilityElementsHidden
          >
            {stripTriggerAccessibility(props.children)}
          </View>
        </Pressable>
      )}
      {anchor === null ? null : (
        <AndroidAnchoredMenuOverlay
          anchor={anchor}
          actions={props.actions}
          title={props.title}
          onPressAction={props.onPressAction}
          onClose={close}
        />
      )}
    </>
  );
}
