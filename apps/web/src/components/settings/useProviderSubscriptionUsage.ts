import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { secondTick } from "@t3tools/client-runtime/clock";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  resolveExternalUsageUrl,
  subscribeSubscriptionUsageCooldown,
  subscriptionUsageCooldownRemainingSeconds,
} from "@t3tools/client-runtime/state/subscription-usage";
import type {
  EnvironmentId,
  ServerProvider,
  ServerProviderSubscriptionUsage,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { useGT, useMessages } from "gt-react";
import { useRef, useState, useSyncExternalStore } from "react";

import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";

type ProviderUsageUnreadyReason = "disabled" | "notInstalled" | "unauthenticated" | null;

const getZero = () => 0;

function useCooldownSeconds(cooldownUntil: string | undefined): number {
  return useSyncExternalStore(
    (listener) => subscribeSubscriptionUsageCooldown(cooldownUntil, secondTick, listener),
    () =>
      cooldownUntil === undefined
        ? 0
        : subscriptionUsageCooldownRemainingSeconds({ cooldownUntil }, secondTick.getSnapshot()),
    getZero,
  );
}

function resolveProviderUsageUnreadyReason(
  provider: Pick<ServerProvider, "enabled" | "installed" | "auth">,
): ProviderUsageUnreadyReason {
  if (!provider.enabled) return "disabled";
  if (!provider.installed) return "notInstalled";
  if (provider.auth.status === "unauthenticated") return "unauthenticated";
  return null;
}

export function useProviderSubscriptionUsage(input: {
  readonly environmentId: EnvironmentId;
  readonly provider: ServerProvider;
}): {
  readonly usage: ServerProviderSubscriptionUsage | undefined;
  readonly canManage: boolean;
  readonly pending: boolean;
  readonly cooldownSeconds: number;
  readonly unreadyReason: ProviderUsageUnreadyReason;
  readonly requestError: string | null;
  readonly externalUrl: string | null;
  readonly canTrigger: boolean;
  readonly triggerCheck: () => Promise<void>;
} {
  const { environmentId, provider } = input;
  const gt = useGT();
  const messages = useMessages();
  const canManage = useAtomValue(
    serverEnvironment.queryProviderUsage.permissionAtom(environmentId),
  );
  const queryProviderUsage = useAtomCommand(serverEnvironment.queryProviderUsage, {
    reportFailure: false,
    reportDefect: false,
  });
  const targetKey = `${environmentId}:${provider.instanceId}`;
  const pendingRef = useRef<string | null>(null);
  const [pendingTarget, setPendingTarget] = useState<string | null>(null);
  const [errorState, setErrorState] = useState<{
    readonly targetKey: string;
    readonly message: string;
  } | null>(null);

  const usage = provider.subscriptionUsage;
  const pending = pendingTarget === targetKey;
  const requestError = errorState?.targetKey === targetKey ? errorState.message : null;
  const cooldownSeconds = useCooldownSeconds(usage?.cooldownUntil);
  const unreadyReason = resolveProviderUsageUnreadyReason(provider);
  const externalUrl = resolveExternalUsageUrl(usage);
  const canTrigger = canManage && !pending && cooldownSeconds === 0 && unreadyReason === null;

  const triggerCheck = async () => {
    const requestTarget = targetKey;
    if (pendingRef.current === requestTarget || !canTrigger) return;
    pendingRef.current = requestTarget;
    setPendingTarget(requestTarget);
    setErrorState((previous) => (previous?.targetKey === requestTarget ? null : previous));
    const result = await queryProviderUsage({
      environmentId,
      input: { instanceId: provider.instanceId },
    });
    if (pendingRef.current === requestTarget) {
      pendingRef.current = null;
    }
    setPendingTarget((previous) => (previous === requestTarget ? null : previous));
    if (result._tag === "Success") return;
    if (!isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      const message =
        failure instanceof Error
          ? (errorDisplayMessage(failure, messages) ?? failure.message)
          : gt("Could not check subscription usage.");
      setErrorState((previous) =>
        previous && previous.targetKey !== requestTarget
          ? previous
          : { targetKey: requestTarget, message },
      );
    }
  };

  return {
    usage,
    canManage,
    pending,
    cooldownSeconds,
    unreadyReason,
    requestError,
    externalUrl,
    canTrigger,
    triggerCheck,
  };
}
