import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT } from "gt-react-native";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { useEnvironmentServerConfig } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useStopGuestSharing } from "../threads/ThreadGuestShareBar";
import { SettingsSection } from "./components/SettingsSection";

/** The environment's threads with a guest link that still works, each with the way to end it. */
export function SharedThreadsSection(props: { readonly environmentId: EnvironmentId }) {
  const { environmentId } = props;
  const gt = useGT();
  const supported =
    useEnvironmentServerConfig(environmentId)?.environment.capabilities.guestShareList === true;
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const { data, refresh } = useEnvironmentQuery(
    supported ? serverEnvironment.guestShares({ environmentId, input: {} }) : null,
  );
  const { stopSharing, busy } = useStopGuestSharing(refresh);
  if (data === null || data.shares.length === 0) return null;
  return (
    <SettingsSection title={gt`Shared threads`}>
      {data.shares.map(({ threadId, title, guestName }) => (
        <View key={threadId} className="flex-row items-center gap-3 p-4">
          <View className="min-w-0 flex-1 gap-0.5">
            <Text numberOfLines={1} className="text-base text-foreground">
              {title}
            </Text>
            <Text numberOfLines={1} className="text-sm text-foreground-muted">
              {guestName === null ? gt`Guest link active` : gt`${{ guestName }} is a guest`}
            </Text>
          </View>
          <Button
            label={gt`Stop sharing`}
            tone="text"
            disabled={busy || !canOperate}
            onPress={() => stopSharing(scopeThreadRef(environmentId, threadId))}
          />
        </View>
      ))}
    </SettingsSection>
  );
}
