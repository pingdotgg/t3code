import { useAtomValue } from "@effect/atom-react";
import { providerClients } from "@t3tools/client-runtime/provider-clients";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { resetCreditFailureText } from "@t3tools/client-runtime/state/usage";
import {
  AuthProvidersManageScope,
  EnvironmentId,
  type ProviderConsumeResetCreditInput,
  type ProviderConsumeResetCreditOutcome,
  type ServerProviderResetCredits,
} from "@t3tools/contracts";
import {
  collectLimitAccounts,
  collectLimitPools,
  paceRemainingPercent,
  remainingPercent,
  type ResetCreditChoice,
} from "@t3tools/shared/usageLimits";
import { resetCreditChoices } from "@t3tools/shared/usageLimitsCopy";
import { type ReactNode, useState } from "react";
import { useRoute } from "react-nitro-navigation";
import { ScrollView, ScrollViewContent, Text, View } from "react-nitro-renderer";

import type { UsageRoutes } from "../../routes.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import {
  environmentSession,
  readEnvironmentScope,
  serverEnvironment,
  sessionHasScope,
} from "../../state/server.ts";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { selectPresentations, useNowMinuteMs } from "./UsageLimits.tsx";

const OUTCOME_TEXT: Record<ProviderConsumeResetCreditOutcome, string> = {
  reset: "Reset applied. Your windows have cleared.",
  nothingToReset: "Nothing to reset right now.",
  noCredit: "No reset credit left.",
  alreadyRedeemed: "That credit was already redeemed.",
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
      onPress={() => {
        if (props.disabled !== true) props.onPress();
      }}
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

/** apps/mobile confirms in an alert; Nitro has none, so the confirmation opens in place. */
function ResetCredits(props: {
  readonly environmentId: EnvironmentId;
  readonly input: ProviderConsumeResetCreditInput;
  readonly credits: ServerProviderResetCredits;
  readonly now: number;
}) {
  const theme = useTheme();
  const canManage = useAtomValue(
    environmentSession.sessionStateAtom(props.environmentId),
    (result) => sessionHasScope(result, AuthProvidersManageScope),
  );
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);

  const redeem = async (choice: ResetCreditChoice) => {
    if (!readEnvironmentScope(props.environmentId, AuthProvidersManageScope)) return;
    setConfirming(null);
    setBusy(true);
    setStatus(null);
    const result = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.consumeResetCredit,
      { environmentId: props.environmentId, input: choice.input },
      { reportFailure: false },
    );
    setBusy(false);
    setStatus(
      result._tag === "Success"
        ? (result.value.warning ?? OUTCOME_TEXT[result.value.outcome])
        : resetCreditFailureText(result),
    );
  };

  return (
    <View layout={{ gap: 8 }}>
      {resetCreditChoices(props.credits, props.input, props.now).map((choice) => (
        <View key={choice.key} layout={{ gap: 8 }}>
          <View layout={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 12 }}>
            <Text fontSize={12} color={theme.tertiary} numberOfLines={0} layout={{ flexShrink: 1 }}>
              {choice.summary}
            </Text>
            {choice.availableCount > 0 && confirming !== choice.key ? (
              <PillButton
                label={busy ? "Using…" : choice.actionLabel}
                disabled={busy || !canManage}
                onPress={() => setConfirming(choice.key)}
              />
            ) : null}
          </View>
          {confirming === choice.key ? (
            <View layout={{ gap: 8 }}>
              <Text fontSize={14} fontWeight="medium" color={theme.foreground}>
                Use a reset credit?
              </Text>
              <Text fontSize={14} color={theme.secondary} numberOfLines={0}>
                {choice.confirmDescription}
              </Text>
              <View layout={{ flexDirection: "row", gap: 8 }}>
                <PillButton label="Cancel" onPress={() => setConfirming(null)} />
                <PillButton label="Use credit" onPress={() => void redeem(choice)} />
              </View>
            </View>
          ) : null}
        </View>
      ))}
      {canManage ? null : (
        <Text fontSize={12} color={theme.tertiary}>
          This connection cannot manage provider accounts.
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
  const theme = useTheme();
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
    <ScrollView style={{ background: theme.screen }}>
      <ScrollViewContent layout={{ gap: 20, padding: 20 }}>
        {!account || !window ? (
          <Text fontSize={16} color={theme.secondary} numberOfLines={0}>
            This account is no longer reporting limits on the selected environments.
          </Text>
        ) : (
          <>
            <View layout={{ gap: 8 }}>
              <Text fontSize={20} fontWeight="bold" color={theme.foreground}>
                {account.displayName ??
                  providerClients.get(account.driver)?.label ??
                  account.driver}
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
                {`${remainingPercent(window)}% left`}
              </Text>
              {window.resetsAt ? (
                <Text fontSize={14} color={theme.secondary}>
                  {`Resets ${new Date(window.resetsAt).toLocaleString(undefined, {
                    dateStyle: "medium",
                    timeStyle: "short",
                  })}`}
                </Text>
              ) : null}
              {evenPace === null ? null : (
                <Text fontSize={14} color={theme.secondary}>
                  {`Even pace: ${evenPace}% left by now`}
                </Text>
              )}
              {reset && reset.restoresPercent > 0 ? (
                <Text fontSize={14} color={theme.secondary}>
                  {`Restores ${reset.restoresPercent}% of the pool`}
                </Text>
              ) : null}
            </Card>
            <Card gap={8}>
              <Text fontSize={14} fontWeight="medium" color={theme.foreground}>
                {account.environments.length ? "Signed in" : "Source"}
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
                  Reset credits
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
      </ScrollViewContent>
    </ScrollView>
  );
}
