import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  hasAnyThreadDeliveryStatus,
  type ThreadDeliveryStatusBuiltinIcon,
  type ThreadDeliveryStatusIcon,
  type ThreadDeliveryStatusMatch,
  type ThreadDeliveryStatusTone,
} from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { PullRequestGlyph } from "../pull-requests/pullRequestGlyphs";

const DELIVERY_STATUS_SYMBOL_BY_ICON: Record<ThreadDeliveryStatusBuiltinIcon, AppSymbolName> = {
  "git-commit": "git.commit",
  "cloud-upload": "arrow.up.circle",
  eye: "eye",
  "git-merge": PullRequestGlyph.merged,
  "git-merge-solid": PullRequestGlyph.merged,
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

const SOLID_BUILTIN_ICONS = new Set<ThreadDeliveryStatusBuiltinIcon>([
  "git-merge-solid",
  "rocket-solid",
]);

const DELIVERY_STATUS_TONE_STYLES: Record<
  ThreadDeliveryStatusTone,
  {
    readonly bgClassName: string;
    readonly solidBgClassName: string;
    readonly textClassName: string;
    readonly iconTintClassName: string;
  }
> = {
  amber: {
    bgClassName: "bg-adaptive-amber-500-a12-a16",
    solidBgClassName: "bg-warning-foreground",
    textClassName: "text-adaptive-amber-700-300",
    iconTintClassName: "accent-adaptive-amber-700-300",
  },
  blue: {
    bgClassName: "bg-adaptive-sky-500-a12-a16",
    solidBgClassName: "bg-adaptive-sky-600-400",
    textClassName: "text-adaptive-sky-600-400",
    iconTintClassName: "accent-adaptive-sky-600-400",
  },
  purple: {
    bgClassName: "bg-adaptive-violet-500-a12-a16",
    solidBgClassName: "bg-adaptive-violet-600-400",
    textClassName: "text-adaptive-violet-600-400",
    iconTintClassName: "accent-adaptive-violet-600-400",
  },
  green: {
    bgClassName: "bg-adaptive-emerald-500-a12-a16",
    solidBgClassName: "bg-adaptive-emerald-600-400",
    textClassName: "text-adaptive-emerald-600-400",
    iconTintClassName: "accent-adaptive-emerald-600-400",
  },
  red: {
    bgClassName: "bg-adaptive-rose-500-a12-a16",
    solidBgClassName: "bg-adaptive-rose-600-400",
    textClassName: "text-adaptive-rose-600-400",
    iconTintClassName: "accent-adaptive-rose-600-400",
  },
  gray: {
    bgClassName: "bg-muted",
    solidBgClassName: "bg-foreground-muted",
    textClassName: "text-muted-foreground",
    iconTintClassName: "accent-muted-foreground",
  },
};

export function DeliveryStatusIconGlyph(props: {
  readonly icon: ThreadDeliveryStatusIcon;
  readonly tone: ThreadDeliveryStatusTone;
  readonly size?: number;
}) {
  const size = props.size ?? 12;
  if (props.icon.kind === "emoji") {
    return <Text style={{ fontSize: size, lineHeight: size + 2 }}>{props.icon.emoji}</Text>;
  }
  const toneStyle = DELIVERY_STATUS_TONE_STYLES[props.tone];
  if (SOLID_BUILTIN_ICONS.has(props.icon.name)) {
    const badgeSize = size + 2;
    return (
      <View
        className={`items-center justify-center rounded-full ${toneStyle.solidBgClassName}`}
        style={{ width: badgeSize, height: badgeSize }}
      >
        <SymbolView
          name={DELIVERY_STATUS_SYMBOL_BY_ICON[props.icon.name]}
          size={Math.max(8, size - 3)}
          tintColorClassName="accent-screen"
        />
      </View>
    );
  }
  return (
    <SymbolView
      name={DELIVERY_STATUS_SYMBOL_BY_ICON[props.icon.name]}
      size={size}
      tintColorClassName={toneStyle.iconTintClassName}
    />
  );
}

function resolveDeliveryStatusLabel(
  match: Pick<ThreadDeliveryStatusMatch, "id" | "label">,
  gt: ReturnType<typeof useGT>,
): string {
  if (match.id === "awaiting-commit" && match.label === "Awaiting commit") {
    return gt({ context: "thread delivery status" })`Awaiting commit`;
  }
  if (match.id === "awaiting-push" && match.label === "Awaiting push") {
    return gt({ context: "thread delivery status" })`Awaiting push`;
  }
  if (match.id === "in-review" && match.label === "In review") {
    return gt({ context: "thread delivery status" })`In review`;
  }
  if (match.id === "awaiting-merge" && match.label === "Awaiting merge") {
    return gt({ context: "thread delivery status" })`Awaiting merge`;
  }
  if (match.id === "merged" && match.label === "Merged") {
    return gt({ context: "thread delivery status" })`Merged`;
  }
  if (match.id === "deployed" && match.label === "Deployed") {
    return gt({ context: "thread delivery status" })`Deployed`;
  }
  return match.label;
}

export function ThreadDeliveryStatusBar(props: {
  readonly deliveryStatus: EnvironmentThreadShell["deliveryStatus"] | null | undefined;
  /** The labels are being classified again; they stay as they are until the answer arrives. */
  readonly refreshing?: boolean;
}) {
  const gt = useGT();
  const status = props.deliveryStatus;
  if (!hasAnyThreadDeliveryStatus(status)) return null;

  return (
    <View className="flex-row flex-wrap items-center gap-1.5 px-4 pb-2">
      {status.matches.map((match) => {
        const toneStyle = DELIVERY_STATUS_TONE_STYLES[match.tone];
        const label = resolveDeliveryStatusLabel(match, gt);
        return (
          <View
            key={match.id}
            className={`flex-row items-center gap-1 rounded-md px-2 py-0.5 ${toneStyle.bgClassName}`}
          >
            <DeliveryStatusIconGlyph icon={match.icon} tone={match.tone} size={12} />
            <Text className={`text-xs font-t3-medium ${toneStyle.textClassName}`}>{label}</Text>
          </View>
        );
      })}
      {props.refreshing ? (
        <AppActivityIndicator
          size="small"
          accessibilityLabel={gt`Refreshing status labels`}
          style={{ transform: [{ scale: 0.6 }] }}
        />
      ) : null}
    </View>
  );
}
