import { widgetInitials, type WidgetPin } from "@t3tools/client-runtime/thread-widgets/pins";
import type { T3Status } from "@t3tools/shared/mcpAppHostApi";
import { Image, Text, View } from "nitro-ui-renderer";

import { isInlineSvgDataUrl } from "../../ui/dataImageUri.ts";
import { imageLoaderFor, svgImageLoaderFor } from "../../ui/RemoteImage.tsx";
import { useTheme } from "../../ui/theme.ts";

const IMAGE_SIZE = 20;
const BAR_WIDTH = 24;

/** A widget's icon with its count, an unread mark and how far along it is. */
export function WidgetIcon(props: {
  readonly pin: WidgetPin;
  readonly unread: boolean;
  readonly status: T3Status | undefined;
}) {
  const theme = useTheme();
  const { pin, unread, status } = props;
  const tone = {
    info: theme.primary,
    success: theme.primary,
    warning: theme.warningForeground,
    error: theme.danger,
  }[status?.tone ?? "info"];
  return (
    <View layout={{ width: 46, height: 44, justifyContent: "flex-end" }}>
      <View
        layout={{
          width: 38,
          height: 38,
          alignItems: "center",
          justifyContent: "center",
          borderWidth: 1,
        }}
        style={{ background: theme.subtle, borderColor: theme.border, cornerRadius: 10 }}
      >
        {pin.icon === undefined ? (
          <Text fontSize={12} fontWeight="semibold" color={theme.secondary}>
            {widgetInitials(pin.name)}
          </Text>
        ) : (
          <Image
            image={
              isInlineSvgDataUrl(pin.icon)
                ? svgImageLoaderFor(pin.icon, IMAGE_SIZE * 3)
                : imageLoaderFor(pin.icon)
            }
            resizeMode="contain"
            layout={{ width: IMAGE_SIZE, height: IMAGE_SIZE, overflow: "hidden" }}
            style={{ cornerRadius: 4 }}
          />
        )}
        {status?.progress === undefined ? null : (
          <View
            layout={{ position: "absolute", left: 6, bottom: 3, width: BAR_WIDTH, height: 2 }}
            style={{ background: theme.border, cornerRadius: 1 }}
          >
            <View
              layout={{ width: BAR_WIDTH * status.progress, height: 2 }}
              style={{ background: tone, cornerRadius: 1 }}
            />
          </View>
        )}
      </View>
      {pin.badge === undefined && !unread ? null : (
        <View
          layout={{
            position: "absolute",
            top: 0,
            right: 0,
            minWidth: pin.badge === undefined ? 10 : 16,
            height: pin.badge === undefined ? 10 : 16,
            paddingLeft: pin.badge === undefined ? 0 : 4,
            paddingRight: pin.badge === undefined ? 0 : 4,
            alignItems: "center",
            justifyContent: "center",
          }}
          style={{ background: unread ? theme.danger : theme.muted, cornerRadius: 8 }}
        >
          {pin.badge === undefined ? null : (
            <Text fontSize={11} fontWeight="semibold" color={theme.screen}>
              {pin.badge > 99 ? "99+" : String(pin.badge)}
            </Text>
          )}
        </View>
      )}
    </View>
  );
}
