import { useAtomValue } from "@effect/atom-react";
import { providerClients } from "@t3tools/client-runtime/provider-clients";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { resetCreditFailureText } from "@t3tools/client-runtime/state/usage";
import { AuthProvidersManageScope } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  ProviderConsumeResetCreditInput,
  ProviderConsumeResetCreditOutcome,
  ServerProviderResetCredits,
} from "@t3tools/contracts/providerUsageLimits";
import {
  collectLimitAccounts,
  collectLimitPools,
  paceRemainingPercent,
  remainingPercent,
  usageLimitDisplayPercent,
  type ResetCreditChoice,
} from "@t3tools/shared/usageLimits";
import {
  nextResetCreditExpiry,
  resetCreditChoices,
  resetCreditExpired,
  resetCreditExpiredText,
} from "@t3tools/shared/usageLimitsCopy";
import { msg } from "gt-i18n";
import { type ReactNode, useState } from "react";
import { useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import type { UsageRoutes } from "../../routes.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { preferencesAtom } from "../../state/preferences.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { useDeadlinePassed } from "../../state/threadList.ts";
import {
  environmentSession,
  readEnvironmentScope,
  serverEnvironment,
  sessionHasScope,
} from "../../state/server.ts";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { selectPresentations, useNowMinuteMs } from "./UsageLimits.tsx";

const OUTCOME_TEXT: Record<ProviderConsumeResetCreditOutcome, string> = {
  reset: msg("Reset applied. Your windows have cleared."),
  nothingToReset: msg("Nothing to reset right now."),
  noCredit: msg("No reset credit left."),
  alreadyRedeemed: msg("That credit was already redeemed."),
};

function Card(props: { readonly children: ReactNode; readonly gap?: number }) {
  const theme = useTheme();
  return (
    <View
      layout={{ gap: props.gap ?? 12, padding: 16 }}
      style={{ background: theme.groupedCard, cornerRadius: 24, cornerCurve: "continuous" }}
    >
      {props.children}
    </View>
  );
}

function PillButton(props: {
  readonly label: string;
  readonly disabled?: boolean;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  return (
    <Pressable
      onPress={props.onPress}
      disabled={props.disabled}
      layout={{
        minHeight: 36,
        justifyContent: "center",
        paddingLeft: 14,
        paddingRight: 14,
      }}
      style={{ background: theme.subtle, cornerRadius: 18, opacity: props.disabled ? 0.45 : 1 }}
    >
      <Text fontSize={14} fontWeight="medium" color={theme.foreground}>
        {props.label}
      </Text>
    </Pressable>
  );
}

/**
 * Choices priced at the later of `now` and a clock that advances exactly when a
 * credit expires, so a minute tick or a report's frozen time never leaves an expired credit usable.
 */
function useResetCreditChoices(
  ...args: Parameters<typeof resetCreditChoices>
): ReturnType<typeof resetCreditChoices> {
  const [credits, input, now, compact, resolve] = args;
  const [seen, setSeen] = useState(() => Date.now());
  const choices = resetCreditChoices(credits, input, Math.max(now, seen), compact, resolve);
  const deadline = nextResetCreditExpiry(choices);
  // Read the clock in the updater: the compiler would cache a bare Date.now() in render.
  if (useDeadlinePassed(deadline) && deadline !== null) {
    setSeen(() => Math.max(deadline, Date.now()));
  }
  return choices;
}

/** apps/mobile confirms in an alert; Nitro has none, so the confirmation opens in place. */
export function ResetCredits(props: {
  readonly environmentId: EnvironmentId;
  readonly input: ProviderConsumeResetCreditInput;
  readonly credits: ServerProviderResetCredits;
  readonly now: number;
}) {
  const theme = useTheme();
  const m = useMessages();
  const canManage = useAtomValue(
    environmentSession.sessionStateAtom(props.environmentId),
    (result) => sessionHasScope(result, AuthProvidersManageScope),
  );
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);

  const choices = useResetCreditChoices(props.credits, props.input, props.now, false, m);

  const redeem = async (choice: ResetCreditChoice) => {
    if (!readEnvironmentScope(props.environmentId, AuthProvidersManageScope)) return;
    setConfirming(null);
    if (resetCreditExpired(choice, Date.now())) {
      setStatus(resetCreditExpiredText(mNow));
      return;
    }
    setBusyKey(choice.key);
    setStatus(null);
    const result = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.consumeResetCredit,
      { environmentId: props.environmentId, input: choice.input },
      { reportFailure: false },
    );
    setBusyKey(null);
    setStatus(
      result._tag === "Success"
        ? (result.value.warning ?? mNow(OUTCOME_TEXT[result.value.outcome]))
        : resetCreditFailureText(result, mNow),
    );
  };

  return (
    <View layout={{ gap: 8 }}>
      {choices.map((choice) => (
        <View key={choice.key} layout={{ gap: 8 }}>
          <View layout={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 12 }}>
            <Text fontSize={12} color={theme.tertiary} numberOfLines={0} layout={{ flexShrink: 1 }}>
              {choice.summary}
            </Text>
            {choice.availableCount > 0 && confirming !== choice.key ? (
              <PillButton
                label={
                  busyKey === choice.key
                    ? m(msg({ context: "reset credit is being used" })`Using…`)
                    : choice.actionLabel
                }
                disabled={busyKey !== null || !canManage}
                onPress={() => setConfirming(choice.key)}
              />
            ) : null}
          </View>
          {confirming === choice.key ? (
            <View layout={{ gap: 8 }}>
              <Text fontSize={14} fontWeight="medium" color={theme.foreground}>
                {m(msg("Use a reset credit?"))}
              </Text>
              <Text fontSize={14} color={theme.secondary} numberOfLines={0}>
                {choice.confirmDescription}
              </Text>
              <View layout={{ flexDirection: "row", gap: 8 }}>
                <PillButton label={m(msg("Cancel"))} onPress={() => setConfirming(null)} />
                <PillButton label={m(msg("Use credit"))} onPress={() => void redeem(choice)} />
              </View>
            </View>
          ) : null}
        </View>
      ))}
      {canManage ? null : (
        <Text fontSize={12} color={theme.tertiary}>
          {m(msg("This connection cannot manage provider accounts."))}
        </Text>
      )}
      {status === null ? null : (
        <Text fontSize={14} color={theme.foreground} numberOfLines={0}>
          {status}
        </Text>
      )}
    </View>
  );
}

export function UsageAccountScreen() {
  const showUsed = useAtomValue(preferencesAtom, (preferences) => preferences.usageLimitsShowUsed);
  const theme = useTheme();
  const m = useMessages();
  const { accountKey, windowId, windowKind, environmentIds } = useRoute()
    .params as UsageRoutes["UsageAccount"];
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const now = useNowMinuteMs();
  const [revealed, setRevealed] = useState(false);
  const selected = selectPresentations(
    presentations,
    environmentIds === null ? null : new Set(environmentIds.map((id) => EnvironmentId.make(id))),
  );
  const accounts = collectLimitAccounts(selected);
  const account = accounts.find((candidate) => candidate.key === accountKey);
  const pool = collectLimitPools(accounts, now)
    .find((candidate) => candidate.driver === account?.driver)
    ?.windows.find((candidate) => candidate.id === windowId && candidate.kind === windowKind);
  const window = pool?.members.find((member) => member.account.key === accountKey)?.window;
  const evenPace = window ? paceRemainingPercent(window, now) : null;
  const reset = pool?.resets.find((candidate) => candidate.member.account.key === accountKey);

  return (
    <ScrollPage
      gap={20}
      paddingTop={20}
      paddingBottom={20}
      paddingHorizontal={20}
      background={theme.screen}
    >
      {!account || !window ? (
        <Text fontSize={16} color={theme.secondary} numberOfLines={0}>
          {m(msg("This account is no longer reporting limits on the selected environments."))}
        </Text>
      ) : (
        <>
          <View layout={{ gap: 8 }}>
            <Text fontSize={20} fontWeight="bold" color={theme.foreground}>
              {account.displayName ?? providerClients.get(account.driver)?.label ?? account.driver}
            </Text>
            {account.email ? (
              <Pressable
                onPress={() => setRevealed((value) => !value)}
                layout={{ minHeight: 44, justifyContent: "center" }}
              >
                <Text fontSize={14} color={theme.secondary}>
                  {revealed ? account.email : "••••••@••••••"}
                </Text>
              </Pressable>
            ) : null}
            {account.plan ? (
              <Text fontSize={14} color={theme.secondary}>
                {account.plan}
              </Text>
            ) : null}
          </View>
          <Card>
            <Text fontSize={14} fontWeight="medium" color={theme.foreground}>
              {window.label}
            </Text>
            <Text fontSize={30} fontWeight="bold" color={theme.foreground}>
              {showUsed
                ? m(
                    msg`${{ used: usageLimitDisplayPercent(remainingPercent(window), true) }}% used`,
                  )
                : m(msg`${{ remaining: remainingPercent(window) }}% left`)}
            </Text>
            {window.resetsAt ? (
              <Text fontSize={14} color={theme.secondary}>
                {m(
                  msg`Resets ${{
                    time: new Date(window.resetsAt).toLocaleString(undefined, {
                      dateStyle: "medium",
                      timeStyle: "short",
                    }),
                  }}`,
                )}
              </Text>
            ) : null}
            {evenPace === null ? null : (
              <Text fontSize={14} color={theme.secondary}>
                {showUsed
                  ? m(
                      msg`Even pace: ${{ elapsed: usageLimitDisplayPercent(evenPace, true) }}% used by now`,
                    )
                  : m(msg`Even pace: ${{ evenPace }}% left by now`)}
              </Text>
            )}
            {reset && reset.restoresPercent > 0 ? (
              <Text fontSize={14} color={theme.secondary}>
                {m(msg`Restores ${{ percent: reset.restoresPercent }}% of the pool`)}
              </Text>
            ) : null}
          </Card>
          <Card gap={8}>
            <Text fontSize={14} fontWeight="medium" color={theme.foreground}>
              {account.environments.length
                ? m(
                    msg({
                      context: "heading for environments signed in to the account",
                    })`Signed in`,
                  )
                : m(msg({ context: "heading for where account limits come from" })`Source`)}
            </Text>
            {account.environments.length ? (
              account.environments.map((environment) => (
                <Text key={environment.environmentId} fontSize={14} color={theme.secondary}>
                  {environment.label}
                </Text>
              ))
            ) : (
              <Text fontSize={14} color={theme.secondary}>
                {account.sourceLabel ?? ""}
              </Text>
            )}
          </Card>
          {account.redeem && account.limits.resetCredits ? (
            <Card>
              <Text fontSize={14} fontWeight="medium" color={theme.foreground}>
                {m(msg("Reset credits"))}
              </Text>
              <ResetCredits
                key={account.key}
                environmentId={account.redeem.environmentId}
                input={account.redeem.input}
                credits={account.limits.resetCredits}
                now={now}
              />
            </Card>
          ) : null}
        </>
      )}
    </ScrollPage>
  );
}
