import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import {
  webhookDeliveryBlocks,
  webhookDeliveryFailed,
  webhookDeliveryLabel,
  webhookDeliveryLine,
} from "@t3tools/client-runtime/scheduled-task-deliveries";
import type * as Atom from "effect/reactivity/Atom";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { useNavigation, useRoute, type StackNavigationProp } from "nitro-ui-navigation";
import { Text } from "nitro-ui-renderer";
import type { ReactNode } from "react";

import { useMessages } from "../../i18n/messages.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { formatQueryError } from "../../state/forge.ts";
import { serverEnvironment } from "../../state/server.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { copyText } from "../../ui/uikit.ts";
import { useAppearanceTypography } from "../../ui/fonts.ts";
import { useNowMinuteMs } from "../usage/UsageLimits.tsx";
import { Note, SettingsPage, StatusRow } from "./controls.tsx";
import { ProblemRow } from "./ProblemRow.tsx";

function useQuery<A, E>(atom: Atom.Atom<AsyncResult.AsyncResult<A, E>>) {
  const result = useAtomValue(atom);
  return {
    data: AsyncResult.getOrElse(result, () => null),
    error: result._tag === "Failure" ? formatQueryError(result.cause) : null,
    isPending: result.waiting,
    refresh: useAtomRefresh(atom),
  };
}

function DeliveryPage(props: {
  readonly query: ReturnType<typeof useQuery<unknown, unknown>>;
  readonly children: ReactNode;
}) {
  const m = useMessages();
  const { query } = props;
  return (
    <SettingsPage
      lazy
      refreshControl={{
        refreshing: query.isPending && query.data !== null,
        onRefresh: query.refresh,
      }}
    >
      {query.error === null ? null : (
        <GroupedSection key="error">
          <ProblemRow title={m(msg("Could not load deliveries"))} reason={query.error} />
        </GroupedSection>
      )}
      {query.data === null && query.error === null ? (
        <Note key="loading">{m(msg("Loading…"))}</Note>
      ) : null}
      {props.children}
    </SettingsPage>
  );
}

/** Recent requests to a task's webhook URL, newest first. */
export function ScheduledTaskDeliveriesScreen() {
  const { environmentId, taskId } = useRoute().params as SettingsRoutes["ScheduledTaskDeliveries"];
  const m = useMessages();
  const nowMs = useNowMinuteMs();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const query = useQuery(
    serverEnvironment.scheduledTaskWebhookDeliveries({
      environmentId,
      input: { id: taskId, acceptAnyOutcome: true },
    }),
  );
  const deliveries = query.data?.deliveries ?? [];
  return (
    <DeliveryPage query={query}>
      {query.data !== null && deliveries.length === 0 ? (
        <Note key="empty">{m(msg("No requests yet."))}</Note>
      ) : null}
      {deliveries.length > 0 ? (
        <GroupedSection separated key="deliveries">
          {deliveries.map((delivery) => (
            <StatusRow
              key={delivery.id}
              title={webhookDeliveryLabel(delivery, m)}
              {...(webhookDeliveryFailed(delivery) ? { tone: "danger" as const } : {})}
              line={webhookDeliveryLine(delivery, nowMs, m)}
              onPress={() =>
                navigation.push("ScheduledTaskDelivery", {
                  environmentId,
                  taskId,
                  deliveryId: delivery.id,
                })
              }
            />
          ))}
        </GroupedSection>
      ) : null}
    </DeliveryPage>
  );
}

export function ScheduledTaskDeliveryScreen() {
  const { environmentId, taskId, deliveryId } = useRoute()
    .params as SettingsRoutes["ScheduledTaskDelivery"];
  const m = useMessages();
  const theme = useTheme();
  const typography = useAppearanceTypography();
  const nowMs = useNowMinuteMs();
  const query = useQuery(
    serverEnvironment.scheduledTaskWebhookDelivery({
      environmentId,
      input: { id: taskId, deliveryId, acceptAnyOutcome: true },
    }),
  );
  const delivery = query.data?.delivery ?? null;
  return (
    <DeliveryPage query={query}>
      {delivery === null ? null : (
        <GroupedSection
          key="outcome"
          {...(delivery.signatureVerified ? { footer: m(msg("Signature verified")) } : {})}
        >
          <StatusRow
            title={webhookDeliveryLabel(delivery, m)}
            {...(webhookDeliveryFailed(delivery) ? { tone: "danger" as const } : {})}
            line={webhookDeliveryLine(delivery, nowMs, m)}
          />
        </GroupedSection>
      )}
      {delivery === null
        ? null
        : webhookDeliveryBlocks(delivery, m).map((block) => (
            <GroupedSection key={block.id} title={block.title}>
              <Pressable
                onPress={() => {}}
                onLongPress={() => copyText(block.text)}
                layout={{ padding: 18 }}
              >
                <Text
                  fontSize={14}
                  color={theme.foreground}
                  numberOfLines={0}
                  {...(typography.monoFont ? { font: typography.monoFont } : {})}
                >
                  {block.text}
                </Text>
              </Pressable>
            </GroupedSection>
          ))}
    </DeliveryPage>
  );
}
