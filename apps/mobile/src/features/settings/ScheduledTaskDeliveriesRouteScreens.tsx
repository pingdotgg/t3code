import { type StaticScreenProps, useNavigation } from "@react-navigation/native";
import {
  webhookDeliveryBlocks,
  webhookDeliveryFailed,
  webhookDeliveryLabel,
  webhookDeliveryLine,
} from "@t3tools/client-runtime/scheduled-task-deliveries";
import type { EnvironmentId, ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import type { ScheduledTaskWebhookDeliveryId } from "@t3tools/contracts/scheduledTask";
import { useGT, useMessages } from "gt-react-native";
import type { ReactNode } from "react";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { ListRow } from "../../components/ui/ListRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { RefreshControl } from "../../components/ui/RefreshControl";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { useNowMinuteMs } from "../../lib/clock";
import { type EnvironmentQueryView, useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { ProblemRow } from "./components/ProblemRow";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";

function DeliveryPage(props: {
  readonly title: string;
  readonly query: EnvironmentQueryView<unknown>;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const { query } = props;
  return (
    <SettingsScreen title={props.title}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
        refreshControl={
          <RefreshControl
            refreshing={query.isPending && query.data !== null}
            onRefresh={query.refresh}
          />
        }
      >
        {query.error !== null ? (
          <SettingsSection>
            <ProblemRow title={gt`Could not load deliveries`} reason={query.error} />
          </SettingsSection>
        ) : null}
        {query.data === null && query.error === null ? (
          <Text className="px-2 text-base text-foreground-muted">{gt`Loading…`}</Text>
        ) : null}
        {props.children}
      </ScrollView>
    </SettingsScreen>
  );
}

/** Recent requests to a task's webhook URL, newest first. */
export function ScheduledTaskDeliveriesRouteScreen({
  route,
}: StaticScreenProps<{
  readonly environmentId: EnvironmentId;
  readonly taskId: ScheduledTaskId;
}>) {
  const { environmentId, taskId } = route.params;
  const gt = useGT();
  const m = useMessages();
  const nowMs = useNowMinuteMs();
  const navigation = useNavigation();
  const query = useEnvironmentQuery(
    serverEnvironment.scheduledTaskWebhookDeliveries({
      environmentId,
      input: { id: taskId, acceptAnyOutcome: true },
    }),
  );
  const deliveries = query.data?.deliveries ?? [];
  return (
    <DeliveryPage title={gt`Deliveries`} query={query}>
      {query.data !== null && deliveries.length === 0 ? (
        <Text className="px-2 text-base text-foreground-muted">{gt`No requests yet.`}</Text>
      ) : null}
      {deliveries.length > 0 ? (
        <SettingsSection>
          {deliveries.map((delivery) => (
            <ListRow
              key={delivery.id}
              label={webhookDeliveryLabel(delivery, m)}
              tone={webhookDeliveryFailed(delivery) ? "danger" : "default"}
              description={webhookDeliveryLine(delivery, nowMs, m)}
              oneLine
              onPress={() =>
                navigation.navigate("SettingsScheduledTaskDelivery", {
                  environmentId,
                  taskId,
                  deliveryId: delivery.id,
                })
              }
            />
          ))}
        </SettingsSection>
      ) : null}
    </DeliveryPage>
  );
}

export function ScheduledTaskDeliveryRouteScreen({
  route,
}: StaticScreenProps<{
  readonly environmentId: EnvironmentId;
  readonly taskId: ScheduledTaskId;
  readonly deliveryId: ScheduledTaskWebhookDeliveryId;
}>) {
  const { environmentId, taskId, deliveryId } = route.params;
  const gt = useGT();
  const m = useMessages();
  const nowMs = useNowMinuteMs();
  const query = useEnvironmentQuery(
    serverEnvironment.scheduledTaskWebhookDelivery({
      environmentId,
      input: { id: taskId, deliveryId, acceptAnyOutcome: true },
    }),
  );
  const delivery = query.data?.delivery ?? null;
  return (
    <DeliveryPage title={gt({ context: "one webhook request" })`Delivery`} query={query}>
      {delivery === null ? null : (
        <>
          <SettingsSection footer={delivery.signatureVerified ? gt`Signature verified` : undefined}>
            <ListRowLayout
              label={webhookDeliveryLabel(delivery, m)}
              tone={webhookDeliveryFailed(delivery) ? "danger" : "default"}
              description={webhookDeliveryLine(delivery, nowMs, m)}
              oneLine
            />
          </SettingsSection>
          {webhookDeliveryBlocks(delivery, m).map((block) => (
            <SettingsSection key={block.id} title={block.title}>
              <Text selectable className="p-4 font-mono text-sm text-foreground">
                {block.text}
              </Text>
            </SettingsSection>
          ))}
        </>
      )}
    </DeliveryPage>
  );
}
