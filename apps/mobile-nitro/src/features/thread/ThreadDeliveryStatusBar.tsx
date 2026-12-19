import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  hasAnyThreadDeliveryStatus,
  type ThreadDeliveryStatusBuiltinIcon,
  type ThreadDeliveryStatusIcon,
  type ThreadDeliveryStatusMatch,
  type ThreadDeliveryStatusTone,
} from "@t3tools/contracts";
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { type Theme, useTheme } from "../../ui/theme.ts";

const ROW_LAYOUT = {
  flexDirection: "row" as const,
  flexWrap: "wrap" as const,
  alignItems: "center" as const,
  gap: 6,
  paddingLeft: 4,
  paddingRight: 4,
  paddingBottom: 6,
};

const PILL_LAYOUT = {
  flexDirection: "row" as const,
  alignItems: "center" as const,
  gap: 4,
  paddingLeft: 7,
  paddingRight: 7,
  paddingTop: 3,
  paddingBottom: 3,
};

const REFRESH_INDICATOR_LAYOUT = { width: 14, height: 14 };

const NITRO_ICON_BY_BUILTIN: Record<ThreadDeliveryStatusBuiltinIcon, string> = {
  "git-commit": "git.commit",
  "cloud-upload": "arrow.up.circle",
  eye: "eye",
  "git-merge": "arrow.triangle.merge",
  "git-merge-solid": "arrow.triangle.merge",
  rocket: "arrow.up.right.circle",
  "rocket-solid": "arrow.up.right",
  "check-circle": "checkmark.circle",
  clock: "clock",
  "alert-triangle": "exclamationmark.triangle",
  flask: "flask",
  wrench: "wrench.and.screwdriver",
  star: "star",
  tag: "tag",
};

const SOLID_NITRO_BUILTIN_ICONS = new Set<ThreadDeliveryStatusBuiltinIcon>([
  "git-merge-solid",
  "rocket-solid",
]);

function deliveryStatusToneColor(tone: ThreadDeliveryStatusTone, theme: Theme): string {
  switch (tone) {
    case "amber":
      return theme.warning;
    case "blue":
      return theme.working;
    case "purple":
      return theme.merged;
    case "green":
      return theme.done;
    case "red":
      return theme.closed;
    case "gray":
      return theme.muted;
  }
}

export function DeliveryStatusNitroIcon(props: {
  readonly icon: ThreadDeliveryStatusIcon;
  readonly tone: ThreadDeliveryStatusTone;
  readonly theme: Theme;
  readonly size?: number;
  readonly opacity?: number;
}) {
  const size = props.size ?? 12;
  if (props.icon.kind === "emoji") {
    return (
      <Text
        fontSize={size}
        iosRenderer="label"
        {...(props.opacity === undefined ? {} : { style: { opacity: props.opacity } })}
      >
        {props.icon.emoji}
      </Text>
    );
  }
  const color = deliveryStatusToneColor(props.tone, props.theme);
  if (SOLID_NITRO_BUILTIN_ICONS.has(props.icon.name)) {
    const badgeSize = size + 2;
    return (
      <View
        layout={{
          width: badgeSize,
          height: badgeSize,
          alignItems: "center",
          justifyContent: "center",
        }}
        style={{
          background: color,
          cornerRadius: badgeSize / 2,
          ...(props.opacity === undefined ? {} : { opacity: props.opacity }),
        }}
      >
        <Icon
          name={NITRO_ICON_BY_BUILTIN[props.icon.name]}
          size={Math.max(8, size - 3)}
          color={props.theme.screen}
        />
      </View>
    );
  }
  return (
    <Icon
      name={NITRO_ICON_BY_BUILTIN[props.icon.name]}
      size={size}
      color={color}
      {...(props.opacity === undefined ? {} : { opacity: props.opacity })}
    />
  );
}

function resolveDeliveryStatusLabel(
  match: Pick<ThreadDeliveryStatusMatch, "id" | "label">,
  m: ReturnType<typeof useMessages>,
): string {
  if (match.id === "awaiting-commit" && match.label === "Awaiting commit") {
    return m(msg({ context: "thread delivery status" })`Awaiting commit`);
  }
  if (match.id === "awaiting-push" && match.label === "Awaiting push") {
    return m(msg({ context: "thread delivery status" })`Awaiting push`);
  }
  if (match.id === "in-review" && match.label === "In review") {
    return m(msg({ context: "thread delivery status" })`In review`);
  }
  if (match.id === "awaiting-merge" && match.label === "Awaiting merge") {
    return m(msg({ context: "thread delivery status" })`Awaiting merge`);
  }
  if (match.id === "merged" && match.label === "Merged") {
    return m(msg({ context: "thread delivery status" })`Merged`);
  }
  if (match.id === "deployed" && match.label === "Deployed") {
    return m(msg({ context: "thread delivery status" })`Deployed`);
  }
  return match.label;
}

export function ThreadDeliveryStatusBar(props: {
  readonly deliveryStatus: EnvironmentThreadShell["deliveryStatus"] | null | undefined;
  /** The labels are being classified again; they stay as they are until the answer arrives. */
  readonly refreshing?: boolean;
}) {
  const theme = useTheme();
  const m = useMessages();
  const status = props.deliveryStatus;
  if (!hasAnyThreadDeliveryStatus(status)) return null;

  return (
    <View layout={ROW_LAYOUT}>
      {status.matches.map((match) => {
        const color = deliveryStatusToneColor(match.tone, theme);
        const label = resolveDeliveryStatusLabel(match, m);
        return (
          <View
            key={match.id}
            layout={PILL_LAYOUT}
            style={{ background: theme.subtle, cornerRadius: 6, cornerCurve: "continuous" }}
          >
            <DeliveryStatusNitroIcon icon={match.icon} tone={match.tone} theme={theme} size={12} />
            <Text fontSize={12} fontWeight="medium" color={color} iosRenderer="label">
              {label}
            </Text>
          </View>
        );
      })}
      {props.refreshing ? <ActivityIndicator layout={REFRESH_INDICATOR_LAYOUT} /> : null}
    </View>
  );
}
