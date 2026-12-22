import { useAtomValue } from "@effect/atom-react";
import {
  SourceControlProviderKind,
  type EnvironmentId,
  type SourceControlProviderDiscoveryItem,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { useEffect, useEffectEvent, useState } from "react";
import { useUiTranslation } from "../../hooks/useUiTranslation";
import { sourceControlEnvironment } from "../../state/sourceControl";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { MeituanDefaultReviewersSection } from "./MeituanDefaultReviewersSection";
import { SettingsRow, SettingsSection } from "./settingsLayout";

export function MeituanCodeAuthorizationObserver(props: {
  readonly environmentId: EnvironmentId;
  readonly pending: boolean;
  readonly onChanged: () => void;
}) {
  const canWait = useAtomValue(
    sourceControlEnvironment.waitForSignIn.permissionAtom(props.environmentId),
  );
  const wait = useAtomCommand(sourceControlEnvironment.waitForSignIn, { reportFailure: false });
  const observe = useEffectEvent(async (environmentId: EnvironmentId, isActive: () => boolean) => {
    await wait({
      environmentId,
      input: { provider: SourceControlProviderKind.make("meituan"), host: "git.sankuai.com" },
    });
    if (isActive()) props.onChanged();
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- observes the server-owned authorization process without polling or keeping a collapsed form mounted
  useEffect(() => {
    if (!props.pending || !canWait) return;
    let active = true;
    void observe(props.environmentId, () => active);
    return () => {
      active = false;
    };
  }, [props.environmentId, props.pending, canWait]);
  return null;
}

export function MeituanCodeSettings(props: {
  readonly environmentId: EnvironmentId;
  readonly enabled: boolean;
  readonly reviewersSupported: boolean;
  readonly item?: SourceControlProviderDiscoveryItem;
  readonly onChanged: () => void;
}) {
  const t = useUiTranslation();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pending = props.item?.authorization?.status === "pending";
  const authenticated = props.item?.auth.status === "authenticated";
  const accountLogin = props.item ? Option.getOrUndefined(props.item.auth.account) : undefined;
  const canSignIn = useAtomValue(
    sourceControlEnvironment.startSignIn.permissionAtom(props.environmentId),
  );
  const start = useAtomCommand(sourceControlEnvironment.startSignIn, { reportFailure: false });
  const cancel = useAtomCommand(sourceControlEnvironment.cancelSignIn, { reportFailure: false });
  const errorMessage = error ?? (authenticated ? null : props.item?.authorization?.detail);

  const request = async () => {
    if (!props.enabled || !canSignIn || busy) return;
    setBusy(true);
    setError(null);
    const result = await (pending ? cancel : start)({
      environmentId: props.environmentId,
      input: {
        provider: SourceControlProviderKind.make("meituan"),
        host: "git.sankuai.com",
        ...(pending ? {} : { method: "browser" as const }),
      },
    });
    setBusy(false);
    if (result._tag !== "Success") {
      setError(t("Could not start authorization. Rescan the server and try again."));
    }
    props.onChanged();
  };

  return (
    <div className="grid gap-6">
      <SettingsSection title={t("Meituan Code")}>
        <SettingsRow
          title={t("Authentication")}
          description={
            <>
              <span role="status" className="block wrap-anywhere">
                {pending
                  ? t("Signing in… · Complete browser SSO on the server.")
                  : authenticated
                    ? accountLogin
                      ? `${t("Authenticated")} · ${accountLogin}`
                      : t("Authenticated")
                    : props.item?.auth.status === "unauthenticated"
                      ? t("Not authenticated · Browser SSO opens on the server.")
                      : t("Status unknown")}
              </span>
              {errorMessage ? (
                <span role="alert" className="mt-1 block text-xs text-destructive">
                  {t(errorMessage)}
                </span>
              ) : null}
            </>
          }
          control={
            <Button
              type="button"
              size="xs"
              variant={pending || authenticated ? "outline" : "default"}
              disabled={
                !props.enabled ||
                !canSignIn ||
                busy ||
                (!pending && props.item?.status !== "available")
              }
              onClick={() => void request()}
            >
              {busy ? <Spinner /> : null}
              {t(pending ? "Cancel sign-in" : authenticated ? "Re-authorize" : "Sign in")}
            </Button>
          }
        />
      </SettingsSection>
      {props.reviewersSupported ? (
        <MeituanDefaultReviewersSection
          environmentId={props.environmentId}
          enabled={props.enabled}
        />
      ) : null}
    </div>
  );
}
