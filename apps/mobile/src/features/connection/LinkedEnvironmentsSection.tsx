import { useGT, plural, part } from "gt-react-native";
import { RegistryContext } from "@effect/atom-react";
import { offersLinkedEnvironments } from "@t3tools/client-runtime/link-request";
import { peerLinkHealth } from "@t3tools/client-runtime/state/peerLinks";
import { PEER_MCP_SESSION_TIMEOUT } from "@t3tools/shared/remote";
import { useFocusEffect } from "@react-navigation/native";
import { AuthAccessReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import { useCallback, useContext, useState } from "react";
import { AppState, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { useEnvironmentServerConfig } from "../../state/entities";
import { peerLinkEnvironment } from "../../state/peerLinks";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { SettingsSection } from "../settings/components/SettingsSection";

export function LinkedEnvironmentsSection(props: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
}) {
  const gt = useGT();
  const config = useEnvironmentServerConfig(props.environmentId);
  const canRead = useEnvironmentScope(props.environmentId, AuthAccessReadScope);
  const supported = canRead && offersLinkedEnvironments(config);
  const listAtom = supported
    ? peerLinkEnvironment.list({ environmentId: props.environmentId, input: {} })
    : null;
  const links = useEnvironmentQuery(listAtom);
  const registry = useContext(RegistryContext);
  // Links change outside this client, and the shared list only revalidates when built, so
  // showing the screen and bringing the app back ask again.
  useFocusEffect(
    useCallback(() => {
      if (listAtom === null) return;
      const askAgain = () => {
        if (!registry.get(listAtom).waiting) registry.refresh(listAtom);
      };
      askAgain();
      const subscription = AppState.addEventListener("change", (state) => {
        if (state === "active") askAgain();
      });
      return () => subscription.remove();
    }, [listAtom, registry]),
  );
  const [nowMs, setNowMs] = useState(Date.now);
  const hasLinks = supported && (links.data?.links.length ?? 0) > 0;
  useFocusEffect(
    useCallback(() => {
      if (!hasLinks) return;
      const updateNow = () => setNowMs(Date.now());
      updateNow();
      const timer = setInterval(updateNow, 60_000);
      const subscription = AppState.addEventListener("change", (state) => {
        if (state === "active") updateNow();
      });
      return () => {
        clearInterval(timer);
        subscription.remove();
      };
    }, [hasLinks]),
  );
  if (!supported || links.error || !links.data || links.data.links.length === 0) return null;
  const now = DateTime.makeUnsafe(nowMs);
  return (
    <View className="mt-5 gap-3">
      <SettingsSection title={gt`Linked from ${{ environment: props.environmentLabel }}`}>
        {links.data.links.map((link) => {
          const health = peerLinkHealth(link, now);
          const warning = health.kind === "reachable" ? health.sessionWarning : undefined;
          const hasSessionTimeout =
            warning !== undefined ||
            (health.kind === "failing" && health.detail.includes(PEER_MCP_SESSION_TIMEOUT));
          const status =
            health.kind === "expired"
              ? gt`Expired. Link it again with a new pairing code.`
              : health.kind === "unreachable"
                ? (health.detail ?? gt`Not answering right now.`)
                : health.kind === "failing"
                  ? health.detail
                  : health.expiresInDays !== null
                    ? gt`${plural(
                        { count: health.expiresInDays },
                        {
                          one: part`Expires in ${{ count: health.expiresInDays }} day`,
                          other: part`Expires in ${{ count: health.expiresInDays }} days`,
                        },
                      )}`
                    : gt`Reachable`;
          return (
            <View key={link.environmentId} className="gap-0.5 p-4">
              <Text className="text-base font-t3-bold text-foreground">{link.label}</Text>
              <Text
                className={
                  health.kind === "reachable" && health.expiresInDays === null && !warning
                    ? "text-xs text-foreground-muted"
                    : "text-xs text-danger-foreground"
                }
                numberOfLines={hasSessionTimeout ? undefined : 2}
              >
                {warning ? `${status} · ${warning}` : status}
              </Text>
            </View>
          );
        })}
      </SettingsSection>
    </View>
  );
}
