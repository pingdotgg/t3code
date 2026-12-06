import { usageCommandError } from "@t3tools/client-runtime/mtalk/usage/detection";
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import { latestUsageHost } from "@t3tools/shared/mtalk/usage/host";
import { T, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { environmentPresentations } from "../../state/presentation";
import { useAtomCommand } from "../../state/use-atom-command";
import { usageSourceAtoms, usageHostWriterAtom } from "./state";

export function FleetUsage({
  environmentId,
  writerId: fallbackWriterId,
}: {
  readonly environmentId: EnvironmentId;
  readonly writerId: EnvironmentId | undefined;
}) {
  const gt = useGT();
  const messages = useMessages();
  const writableId = useAtomValue(usageHostWriterAtom);
  const writerId = writableId ?? fallbackWriterId ?? environmentId;
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const choice = latestUsageHost(presentations);
  const presentation = presentations.get(environmentId);
  const connected = presentation?.connection.phase === "connected";
  const canManage = useAtomValue(usageSourceAtoms.setHost.permissionAtom(writerId));
  const setHost = useAtomCommand(usageSourceAtoms.setHost, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const writer = presentations.get(writerId)?.serverConfig;
  const supported = writer?.mtalkUsageHostWritable === true;
  const host = choice?.environmentId === environmentId;
  const save = async () => {
    setBusy(true);
    setError(null);
    const result = await setHost({ environmentId: writerId, input: { environmentId } });
    setError(usageCommandError(result, messages));
    setBusy(false);
  };
  return (
    <View className="gap-2">
      <Text className="text-xs text-foreground-muted">
        {connected ? <T>Connected from this device</T> : <T>Not connected from this device</T>}
      </Text>
      {host ? (
        <View className="self-start rounded-full border border-border-subtle px-2 py-1">
          <Text className="text-xs text-foreground-muted">
            <T>Usage host</T>
          </Text>
        </View>
      ) : null}
      {connected ? (
        presentation.serverConfig?.usageLimitSources?.length ? (
          presentation.serverConfig.usageLimitSources.map((source) => (
            <Text key={source.id} className="text-xs text-foreground-muted">
              {source.label}
              {source.error ? ` · ${source.error}` : ""}
            </Text>
          ))
        ) : (
          <Text className="text-xs text-foreground-muted">
            <T>No usage sources configured</T>
          </Text>
        )
      ) : null}
      {canManage && supported && !host ? (
        <Button
          size="compact"
          disabled={busy}
          onPress={() => void save()}
          label={gt`Make usage host`}
        />
      ) : null}
      {error ? (
        <Text accessibilityRole="alert" className="text-xs text-danger-foreground">
          {error}
        </Text>
      ) : null}
    </View>
  );
}

export function FleetUsageHost() {
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const choice = latestUsageHost(presentations);
  const writerId = useAtomValue(usageHostWriterAtom);
  if (!choice?.environmentId) return null;
  return (
    <View className="gap-2 rounded-2xl bg-subtle p-3">
      <Text className="text-sm font-t3-medium text-foreground">
        <T>Usage host</T>
        {": "}
        {choice.label ?? choice.environmentId}
      </Text>
      {writerId ? <ClearUsageHost environmentId={writerId} /> : null}
    </View>
  );
}

function ClearUsageHost({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const messages = useMessages();
  const allowed = useAtomValue(usageSourceAtoms.clearHost.permissionAtom(environmentId));
  const clearHost = useAtomCommand(usageSourceAtoms.clearHost, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const clear = async () => {
    setBusy(true);
    setError(null);
    const result = await clearHost({ environmentId, input: undefined });
    setError(usageCommandError(result, messages));
    setBusy(false);
  };
  if (!allowed) return null;
  return (
    <View className="gap-2">
      <Button
        size="compact"
        disabled={busy}
        onPress={() => void clear()}
        label={gt`No usage host`}
      />
      {error ? (
        <Text accessibilityRole="alert" className="text-xs text-danger-foreground">
          {error}
        </Text>
      ) : null}
    </View>
  );
}
