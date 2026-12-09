import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { EnvironmentId, ThreadGuestShareSummary } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useMemo } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { useDeadlinePassed } from "../../lib/clock";
import { environmentThreadShells } from "../../state/threads";
import { useStopGuestSharing } from "../threads/ThreadGuestShareBar";
import { SettingsSection } from "./components/SettingsSection";

function SharedThreadRow(props: {
  readonly thread: EnvironmentThreadShell;
  readonly share: ThreadGuestShareSummary;
}) {
  const { thread, share } = props;
  const gt = useGT();
  const threadRef = useMemo(
    () => scopeThreadRef(thread.environmentId, thread.id),
    [thread.environmentId, thread.id],
  );
  const { stopSharing, disabled } = useStopGuestSharing(threadRef);
  const expired = useDeadlinePassed(Date.parse(share.expiresAt));
  return (
    <View className="flex-row items-center gap-3 p-4">
      <View className="min-w-0 flex-1 gap-0.5">
        <Text numberOfLines={1} className="text-base text-foreground">
          {thread.title}
        </Text>
        <Text numberOfLines={1} className="text-sm text-foreground-muted">
          {expired
            ? gt`Guest link expired`
            : share.guestName === null
              ? gt`Guest link active`
              : gt`${{ guestName: share.guestName }} is a guest`}
        </Text>
      </View>
      <Button label={gt`Stop sharing`} tone="text" disabled={disabled} onPress={stopSharing} />
    </View>
  );
}

/** The environment's threads that have a guest link, each with the way to end it. */
export function SharedThreadsSection(props: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const sharedThreads = useAtomValue(
    environmentThreadShells.guestSharedThreadShellsAtom(props.environmentId),
  );
  if (sharedThreads.length === 0) return null;
  return (
    <SettingsSection title={gt`Shared threads`}>
      {sharedThreads.map((thread) =>
        thread.guestLink == null ? null : (
          <SharedThreadRow key={thread.id} thread={thread} share={thread.guestLink} />
        ),
      )}
    </SettingsSection>
  );
}
