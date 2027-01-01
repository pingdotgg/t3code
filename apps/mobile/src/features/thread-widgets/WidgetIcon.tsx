import { widgetInitials, type WidgetPin } from "@t3tools/client-runtime/thread-widgets/pins";
import type { T3Status, T3Tone } from "@t3tools/shared/mcpAppHostApi";
import { Image } from "expo-image";
import { View } from "react-native";
import Svg, { Rect } from "react-native-svg";
import { withUniwind } from "uniwind";

import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";
import { nativeSvgPreviewUri } from "../../lib/svgDataUrl";

const ThemedSvg = withUniwind(Svg);
const SIZE = 36;
const RING_LENGTH = 2 * (SIZE - 2 + (SIZE - 2)) - 8 * 9 + 2 * Math.PI * 9;
const RING_CLASS: Record<T3Tone, string> = {
  info: "accent-primary",
  success: "accent-adaptive-emerald-600-400",
  warning: "accent-warning-foreground",
  error: "accent-danger-foreground",
};

/** A widget's icon with its count, an unread mark and the ring of what it is doing. */
export function WidgetIcon(props: {
  readonly pin: WidgetPin;
  readonly unread: boolean;
  readonly status: T3Status | undefined;
}) {
  const { pin, unread, status } = props;
  return (
    <View className="size-9 items-center justify-center rounded-[10px] border border-border bg-subtle">
      {pin.icon === undefined ? (
        <Text className="font-t3-semibold text-xs text-foreground-muted">
          {widgetInitials(pin.name)}
        </Text>
      ) : (
        <Image
          source={{ uri: nativeSvgPreviewUri(pin.icon) }}
          contentFit="contain"
          style={{ width: 20, height: 20, borderRadius: 4 }}
        />
      )}
      {status?.progress === undefined ? null : (
        <View className="absolute -inset-px" pointerEvents="none">
          <ThemedSvg
            width={SIZE}
            height={SIZE}
            fill="none"
            colorClassName={RING_CLASS[status.tone ?? "info"]}
          >
            <Rect
              x={1}
              y={1}
              width={SIZE - 2}
              height={SIZE - 2}
              rx={9}
              stroke="currentColor"
              strokeWidth={2}
              strokeLinecap="round"
              strokeDasharray={RING_LENGTH}
              strokeDashoffset={RING_LENGTH * (1 - status.progress)}
            />
          </ThemedSvg>
        </View>
      )}
      {pin.badge === undefined && !unread ? null : (
        <View
          className={cn(
            "absolute items-center justify-center rounded-full",
            pin.badge === undefined
              ? "-right-0.5 -top-0.5 size-2.5"
              : "-right-1.5 -top-1.5 h-4 min-w-4 px-1",
            unread ? "bg-danger-foreground" : "bg-foreground-muted",
          )}
        >
          {pin.badge === undefined ? null : (
            <Text className="font-t3-semibold text-3xs text-screen">
              {pin.badge > 99 ? "99+" : pin.badge}
            </Text>
          )}
        </View>
      )}
    </View>
  );
}
