import {
  AuthProvidersManageScope,
  type EnvironmentId,
  isManagedDriverAllowed,
  type ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import { msg, useGT, useMessages, mSource } from "gt-react";
import { memo, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { InfoIcon, XIcon } from "lucide-react";
import { observeResize } from "~/lib/observeResize";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "../ui/alert";
import { Button, InlineButton } from "../ui/button";
import type { MessageResolver } from "../../i18n/messages";
import { welcomeGuidesInstance } from "../../onboarding/welcomePage.logic";
import { formatProviderDriverKindLabel } from "../../providerModels";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { useEnvironments } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { RefreshIcon } from "../ui/refresh-icon";
import { useUiTranslation } from "~/hooks/useUiTranslation";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

function getIncompatibleVersion(status: ServerProvider) {
  const compatibility = status.compatibilityAdvisory;
  if (status.status === "error" && status.auth.status === "unauthenticated") return null;
  return compatibility?.status === "broken" ||
    (status.status === "ready" && compatibility?.status === "unsupported")
    ? compatibility
    : null;
}

export function getProviderStatusBannerKey(status: ServerProvider | null): string | null {
  if (!status || status.status === "disabled") return null;
  const incompatible = getIncompatibleVersion(status);
  if (incompatible) {
    return [
      status.instanceId,
      incompatible.status,
      status.version ?? "",
      incompatible.message ?? "",
    ].join("\u0000");
  }
  if (status.status === "ready") return null;
  // Antigravity validates credentials at session start; unknown restart auth is not failure.
  if (
    status.driver === "antigravity" &&
    status.installed &&
    status.status === "warning" &&
    status.auth.status === "unknown"
  ) {
    return null;
  }
  return [status.instanceId, status.status, status.auth.status, status.message ?? ""].join(
    "\u0000",
  );
}

export function shouldShowProviderStatusBanner(
  status: ServerProvider | null,
  isDismissed: boolean,
): boolean {
  return getProviderStatusBannerKey(status) !== null && !isDismissed;
}

// Built-in instance ids such as `codex` repeat across environments.
export function getProviderStatusDismissalKey(
  environmentId: string | undefined,
  status: ServerProvider | null,
): string | null {
  const bannerKey = getProviderStatusBannerKey(status);
  return bannerKey === null ? null : `${environmentId ?? ""}\u0000${bannerKey}`;
}

// A dismissal lasts the session, not one view, so opening another thread cannot bring it back.
const sessionDismissedProviderStatusBannerKeys = new Set<string>();
const dismissalListeners = new Set<() => void>();

export function dismissProviderStatusBannerForSession(bannerKey: string | null): void {
  if (bannerKey === null || sessionDismissedProviderStatusBannerKeys.has(bannerKey)) return;
  sessionDismissedProviderStatusBannerKeys.add(bannerKey);
  for (const listener of dismissalListeners) listener();
}

export function isProviderStatusBannerDismissedForSession(bannerKey: string | null): boolean {
  return bannerKey !== null && sessionDismissedProviderStatusBannerKeys.has(bannerKey);
}

function subscribeToDismissals(listener: () => void) {
  dismissalListeners.add(listener);
  return () => dismissalListeners.delete(listener);
}

export function useProviderStatusBannerDismissed(bannerKey: string | null): boolean {
  return useSyncExternalStore(subscribeToDismissals, () =>
    isProviderStatusBannerDismissedForSession(bannerKey),
  );
}

export function hasProviderSetup(status: ServerProvider): boolean {
  return (
    status.driver === "antigravity" ||
    status.setup?.canAuthenticate === true ||
    status.setup?.canInstall === true
  );
}

/**
 * What the Welcome page can do for a provider the server can set up: install a CLI that was never
 * installed, or sign in a signed-out one. Null for every other state, which keeps its usual banner.
 */
export function welcomeSetupFor(status: ServerProvider): "install" | "signIn" | null {
  if (!status.installed) return status.setup?.canInstall === true ? "install" : null;
  return status.auth.status === "unauthenticated" && status.setup?.canAuthenticate === true
    ? "signIn"
    : null;
}

/** Components pass `useMessages()` so the message follows a language switch. */
export function getProviderStatusMessage(
  status: ServerProvider,
  resolve: MessageResolver = mSource,
): string {
  if (
    status.auth.status !== "unauthenticated" &&
    status.compatibilityAdvisory?.status === "broken" &&
    status.compatibilityAdvisory.message
  ) {
    return status.compatibilityAdvisory.message;
  }
  if (status.message) return status.message;
  const providerName = status.displayName?.trim() || formatProviderDriverKindLabel(status.driver);
  if (!status.installed && hasProviderSetup(status)) {
    return resolve(
      msg`Open provider setup to install ${{ provider: formatProviderDriverKindLabel(status.driver) }} on this environment.`,
    );
  }
  if (status.auth.status === "unauthenticated") {
    if (hasProviderSetup(status)) {
      return status.driver === "antigravity"
        ? resolve(msg("Open provider setup to sign in with Google."))
        : resolve(msg("Open provider setup to sign in."));
    }
    return resolve(msg("Sign in via the CLI to authenticate again."));
  }
  return status.status === "ready"
    ? resolve(msg("No models are available for this provider."))
    : status.status === "error"
      ? resolve(msg`${{ provider: providerName }} provider is unavailable.`)
      : resolve(msg`${{ provider: providerName }} provider has limited availability.`);
}

export const ProviderStatusBanner = memo(function ProviderStatusBanner({
  environmentId,
  onDismiss,
  onOpenProviderSetup,
  status,
}: {
  environmentId: EnvironmentId;
  onDismiss: () => void;
  onOpenProviderSetup?: (instanceId: ProviderInstanceId) => void;
  status: ServerProvider | null;
}) {
  const t = useUiTranslation();
  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();
  const { environments } = useEnvironments();
  const canRefresh = useAtomValue(serverEnvironment.refreshProviders.permissionAtom(environmentId));
  // Welcome refuses Set up without this, so the banner offers it only with it.
  const canManageProviders = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    label: t("Refresh provider status"),
  });
  const refreshingRef = useRef(false);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [expandedKey, setExpandedKey] = useState<string | null>(null);
  const [messageTruncated, setMessageTruncated] = useState(false);
  const messageRef = useRef<HTMLDivElement>(null);
  const bannerKey = getProviderStatusBannerKey(status);
  const isMessageExpanded = bannerKey !== null && expandedKey === bannerKey;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures whether line-clamp-3 clips the error banner message so touch users can expand full text
  useLayoutEffect(() => {
    const element = messageRef.current;
    if (bannerKey === null || !element || isMessageExpanded) return;
    const measure = () => setMessageTruncated(element.scrollHeight > element.clientHeight + 1);
    measure();
    return observeResize(element, measure);
  }, [bannerKey, isMessageExpanded]);

  const refresh = async () => {
    if (!status || !canRefresh || refreshingRef.current) return;
    refreshingRef.current = true;
    setIsRefreshing(true);
    await refreshProviders({
      environmentId,
      input: { instanceId: status.instanceId, refreshModels: true },
    });
    refreshingRef.current = false;
    setIsRefreshing(false);
  };

  if (!status || bannerKey === null) {
    return null;
  }

  const providerName = status.displayName?.trim() || formatProviderDriverKindLabel(status.driver);
  const setup = canManageProviders ? welcomeSetupFor(status) : null;
  // Welcome sets up only its first-class rows; another instance opens its own provider settings.
  const openSetup = () => {
    const policy = appAtomRegistry.get(
      serverEnvironment.configValueAtom(environmentId),
    )?.managedPolicy;
    const allowed = (
      appAtomRegistry.get(serverEnvironment.providersValueAtom(environmentId)) ?? []
    ).filter((provider) => isManagedDriverAllowed(policy, provider.driver));
    const instanceId = status.instanceId;
    if (welcomeGuidesInstance(allowed, instanceId)) {
      void navigate({
        to: "/welcome",
        search: { setup: instanceId },
        hash: `agents:${environmentId}`,
      });
    } else {
      void navigate({ to: "/settings/providers", search: { environmentId, instanceId } });
    }
  };
  if (setup !== null) {
    const computer =
      environments.find((environment) => environment.environmentId === environmentId)?.label ??
      gt`this computer`;
    return (
      <div className="pointer-events-auto mx-auto w-fit max-w-[calc(100%-2rem)] pt-3">
        <Alert role="status" surface="glass" controlAlignment="first-line">
          <InfoIcon />
          <AlertTitle>
            {setup === "install"
              ? gt`${{ provider: providerName }} is not set up on ${{ computer }}`
              : gt`${{ provider: providerName }} is not signed in on ${{ computer }}`}
          </AlertTitle>
          <AlertDescription>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <span>
                {setup === "install"
                  ? gt`Install it and sign in. It takes about a minute.`
                  : gt`Sign in to use it here.`}
              </span>
              <Button size="xs" onClick={openSetup}>
                {gt`Set up ${{ provider: providerName }}`}
              </Button>
            </div>
          </AlertDescription>
          <AlertAction>
            <Button
              aria-label={gt`Dismiss ${{ provider: providerName }} setup`}
              onClick={onDismiss}
              size="icon-xs"
              variant="ghost-muted"
            >
              <XIcon />
            </Button>
          </AlertAction>
        </Alert>
      </div>
    );
  }
  const isUnauthenticated = status.status === "error" && status.auth.status === "unauthenticated";
  const incompatible = getIncompatibleVersion(status);
  const title = isUnauthenticated
    ? t("{provider} is unauthenticated", { provider: providerName })
    : incompatible
      ? t(
          incompatible.status === "broken"
            ? "{provider} {version} is known to be broken"
            : "{provider} {version} is unsupported",
          { provider: providerName, version: status.version ?? "" },
        )
      : t("{provider} provider status", { provider: providerName });
  const message = incompatible?.message ?? getProviderStatusMessage(status, messages);
  const isWarning =
    incompatible?.status !== "broken" && (status.status === "warning" || incompatible !== null);

  return (
    <div className="pointer-events-auto mx-auto w-fit max-w-[calc(100%-2rem)] pt-3">
      <Alert
        variant={isWarning ? "warning" : "error"}
        role={incompatible && incompatible.status !== "broken" ? "status" : "alert"}
        surface="glass"
        controlAlignment="first-line"
      >
        <InfoIcon />
        <AlertTitle>{title}</AlertTitle>
        <AlertDescription>
          <div className="flex flex-col gap-2">
            {isMessageExpanded ? (
              <div className="whitespace-pre-wrap wrap-anywhere select-text">{message}</div>
            ) : (
              <SharedTooltipTrigger
                render={
                  messageTruncated ? (
                    <button
                      type="button"
                      aria-expanded={false}
                      onClick={() => setExpandedKey(bannerKey)}
                      className="cursor-pointer text-start focus-visible:outline-2 focus-visible:outline-ring"
                    />
                  ) : (
                    <div />
                  )
                }
                label={message}
                className="whitespace-pre-wrap"
              >
                <div ref={messageRef} className="line-clamp-3 whitespace-pre-wrap wrap-anywhere">
                  {message}
                </div>
              </SharedTooltipTrigger>
            )}
            <div className="flex flex-wrap items-center justify-end gap-3">
              {messageTruncated || isMessageExpanded ? (
                <InlineButton
                  tone="muted"
                  className="me-auto"
                  aria-expanded={isMessageExpanded}
                  onClick={() => setExpandedKey(isMessageExpanded ? null : bannerKey)}
                >
                  {isMessageExpanded ? gt`Show less` : gt`Show more`}
                </InlineButton>
              ) : null}
              {onOpenProviderSetup && hasProviderSetup(status) ? (
                <InlineButton onClick={() => onOpenProviderSetup(status.instanceId)}>
                  {t("Open provider setup")}
                </InlineButton>
              ) : null}
              <Button
                aria-label={t("Refresh {provider} provider status", { provider: providerName })}
                disabled={!canRefresh || isRefreshing}
                onClick={() => void refresh()}
                size="xs"
                variant="outline"
              >
                <RefreshIcon />
                {t(isRefreshing ? "Refreshing..." : "Refresh")}
              </Button>
            </div>
          </div>
        </AlertDescription>
        <AlertAction>
          <Button
            aria-label={t("Dismiss {provider} provider {status}", {
              provider: providerName,
              status: t(status.status),
            })}
            onClick={onDismiss}
            size="icon-xs"
            variant="ghost-muted"
          >
            <XIcon />
          </Button>
        </AlertAction>
      </Alert>
    </div>
  );
});
