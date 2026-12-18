import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { hasAnyThreadDeliveryStatus } from "@t3tools/contracts";
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { Icon } from "../../ui/Icon.tsx";
import { useTheme } from "../../ui/theme.ts";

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

export function ThreadDeliveryStatusBar(props: {
  readonly deliveryStatus: EnvironmentThreadShell["deliveryStatus"] | null | undefined;
}) {
  const theme = useTheme();
  const m = useMessages();
  const status = props.deliveryStatus;
  if (!hasAnyThreadDeliveryStatus(status)) return null;

  return (
    <View layout={ROW_LAYOUT}>
      {status.awaitingCommit ? (
        <View
          layout={PILL_LAYOUT}
          style={{ background: theme.subtle, cornerRadius: 6, cornerCurve: "continuous" }}
        >
          <Icon name="git.commit" size={12} color={theme.warning} />
          <Text fontSize={12} fontWeight="medium" color={theme.warning} iosRenderer="label">
            {m(msg({ context: "thread delivery status" })`Awaiting commit`)}
          </Text>
        </View>
      ) : null}
      {status.awaitingPush ? (
        <View
          layout={PILL_LAYOUT}
          style={{ background: theme.subtle, cornerRadius: 6, cornerCurve: "continuous" }}
        >
          <Icon name="arrow.up.circle" size={12} color={theme.warning} />
          <Text fontSize={12} fontWeight="medium" color={theme.warning} iosRenderer="label">
            {m(msg({ context: "thread delivery status" })`Awaiting push`)}
          </Text>
        </View>
      ) : null}
      {status.inReview ? (
        <View
          layout={PILL_LAYOUT}
          style={{ background: theme.subtle, cornerRadius: 6, cornerCurve: "continuous" }}
        >
          <Icon name="eye" size={12} color={theme.working} />
          <Text fontSize={12} fontWeight="medium" color={theme.working} iosRenderer="label">
            {m(msg({ context: "thread delivery status" })`In review`)}
          </Text>
        </View>
      ) : null}
      {status.awaitingMerge ? (
        <View
          layout={PILL_LAYOUT}
          style={{ background: theme.subtle, cornerRadius: 6, cornerCurve: "continuous" }}
        >
          <Icon name="arrow.triangle.merge" size={12} color={theme.warning} />
          <Text fontSize={12} fontWeight="medium" color={theme.warning} iosRenderer="label">
            {m(msg({ context: "thread delivery status" })`Awaiting merge`)}
          </Text>
        </View>
      ) : null}
      {status.merged ? (
        <View
          layout={PILL_LAYOUT}
          style={{ background: theme.subtle, cornerRadius: 6, cornerCurve: "continuous" }}
        >
          <Icon name="arrow.triangle.merge" size={12} color={theme.merged} />
          <Text fontSize={12} fontWeight="medium" color={theme.merged} iosRenderer="label">
            {m(msg({ context: "thread delivery status" })`Merged`)}
          </Text>
        </View>
      ) : null}
      {status.deployed ? (
        <View
          layout={PILL_LAYOUT}
          style={{ background: theme.subtle, cornerRadius: 6, cornerCurve: "continuous" }}
        >
          <Icon name="arrow.up.right.circle" size={12} color={theme.done} />
          <Text fontSize={12} fontWeight="medium" color={theme.done} iosRenderer="label">
            {m(msg({ context: "thread delivery status" })`Deployed`)}
          </Text>
        </View>
      ) : null}
    </View>
  );
}
