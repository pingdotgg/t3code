import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { MenuAction } from "@react-native-menu/menu";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { RelayClientEnvironmentRecord } from "@t3tools/contracts/relay";
import { useAtomValue } from "@effect/atom-react";
import { msg, useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import { Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppBar } from "../../components/ui/AppBar";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { Menu } from "../../components/ui/Menu";
import { Notice } from "../../components/ui/Notice";
import { RefreshControl } from "../../components/ui/RefreshControl";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { useControlTheme } from "../../components/ui/useControlTheme";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { relayEnvironmentDiscovery } from "../../state/relay";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  deregisterManagedRelayEnvironmentCommand,
  useManagedRelayEnvironments,
} from "./managedRelayState";
import { signInWithTruSphere, signOutOfTruSphere } from "./teamRelayAccountService";
import { teamRelayAccountAtom, teamRelayAccountLoadedAtom } from "./teamRelayAccountStore";
import { TruSphereSignInButton, TruSphereWordmark } from "./TruSphereSignInButton";

export function TruSphereAccountView(props: { readonly onClose: () => void }) {
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const { colorScheme } = useControlTheme();
  const insets = useSafeAreaInsets();
  const account = useAtomValue(teamRelayAccountAtom);
  const isLoaded = useAtomValue(teamRelayAccountLoadedAtom);
  const environmentsState = useManagedRelayEnvironments();
  const deregisterEnvironment = useAtomCommand(deregisterManagedRelayEnvironmentCommand, {
    reportFailure: false,
  });
  const refreshRelayEnvironments = useAtomCommand(relayEnvironmentDiscovery.refreshAfterMutation, {
    reportFailure: false,
  });

  const [busy, setBusy] = useState<"sign-in" | "sign-out" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [deregisteringId, setDeregisteringId] = useState<EnvironmentId | null>(null);
  const mutationPendingRef = useRef(false);

  const handleSignIn = async () => {
    if (busy !== null) return;
    setBusy("sign-in");
    setError(null);
    const result = await signInWithTruSphere();
    setBusy(null);
    if (result.ok) {
      props.onClose();
      return;
    }
    if (result.error !== null) setError(m(result.error));
  };

  const handleSignOut = () => {
    if (busy !== null) return;
    Dialog.confirm({
      title: gt`Sign out of TruSphere?`,
      message: gt`Your computers, messages, and bots will be removed from this phone until you sign in again.`,
      confirmText: gt`Sign out`,
      destructive: true,
      onConfirm: () => {
        setBusy("sign-out");
        setError(null);
        void signOutOfTruSphere()
          .then(() => {
            setBusy(null);
            props.onClose();
          })
          .catch(() => {
            setBusy(null);
            setError(
              gt`Some of your account is still on this phone. Restart the app to finish signing out.`,
            );
          });
      },
    });
  };

  const handleForgetEnvironment = (environment: RelayClientEnvironmentRecord) => {
    const accountId = environmentsState.accountId;
    if (!accountId || mutationPendingRef.current) return;
    Dialog.confirm({
      title: gt`Remove computer?`,
      message: gt`“${{ environment: environment.label }}” will be removed from your account. It will reappear the next time that computer connects while signed in.`,
      confirmText: gt`Remove`,
      destructive: true,
      onConfirm: () => {
        void (async () => {
          mutationPendingRef.current = true;
          setDeregisteringId(environment.environmentId);
          const result = await deregisterEnvironment({
            accountId,
            environmentId: environment.environmentId,
            linkedAt: environment.linkedAt,
          });
          mutationPendingRef.current = false;
          setDeregisteringId(null);
          if (result._tag === "Success") {
            environmentsState.refresh();
            void refreshRelayEnvironments();
            return;
          }
          if (isAtomCommandInterrupted(result)) return;
          const cause = squashAtomCommandFailure(result);
          const detail =
            cause instanceof Error
              ? (errorDisplayMessage(cause, m) ?? cause.message)
              : gt`Could not remove the computer.`;
          Dialog.alert(gt`Could not remove computer`, detail);
        })();
      },
    });
  };

  const environmentMenuActions = [
    {
      id: "remove",
      title: gt`Remove`,
      image: "trash",
      attributes: { destructive: true },
    },
  ] satisfies MenuAction[];

  const linkedAtLabel = (value: string) => {
    const date = new Date(value);
    return Number.isNaN(date.getTime())
      ? gt`Link date unavailable`
      : m(
          msg`Linked ${{ date: new Intl.DateTimeFormat(locale, { dateStyle: "medium" }).format(date) }}`,
        );
  };

  return (
    <View collapsable={false} className="flex-1 bg-sheet">
      <AppBar
        title={account ? gt`TruSphere Account` : gt`Sign in`}
        onClose={props.onClose}
        refresh={
          account
            ? {
                accessibilityLabel: gt`Refresh computers`,
                disabled: environmentsState.isPending,
                onPress: () => {
                  environmentsState.refresh();
                  void refreshRelayEnvironments();
                },
              }
            : undefined
        }
      />

      {!isLoaded ? (
        <View className="flex-1 items-center justify-center">
          <AppActivityIndicator />
        </View>
      ) : account === null ? (
        <ScreenScrollView
          contentInsetAdjustmentBehavior="automatic"
          contentContainerStyle={{
            gap: 20,
            paddingHorizontal: 20,
            paddingTop: 24,
            paddingBottom: Math.max(insets.bottom, 24) + 24,
          }}
        >
          <View className="gap-3 rounded-[24px] bg-grouped-card p-6">
            <TruSphereWordmark surface={colorScheme === "dark" ? "dark" : "light"} height={24} />
            <Text className="text-base leading-normal text-foreground-muted">
              {gt`Connect to your computers, coding threads, Ping, and bots automatically, with no pairing codes or addresses needed.`}
            </Text>
            {error ? <Notice tone="danger" message={error} /> : null}
            <View className="pt-2">
              <TruSphereSignInButton
                action="continue"
                fullWidth
                loading={busy === "sign-in"}
                disabled={busy !== null}
                onPress={() => void handleSignIn()}
              />
            </View>
          </View>
          <Text className="px-2 text-center text-xs leading-normal text-foreground-muted">
            {gt`Opens TruSphere in your browser. Your phone keeps only its own device key in secure storage.`}
          </Text>
        </ScreenScrollView>
      ) : (
        <ScreenScrollView
          contentInsetAdjustmentBehavior="automatic"
          contentContainerStyle={{
            gap: 20,
            paddingHorizontal: 20,
            paddingTop: 16,
            paddingBottom: Math.max(insets.bottom, 24) + 24,
          }}
          refreshControl={
            <RefreshControl
              refreshing={environmentsState.isPending && environmentsState.data !== null}
              onRefresh={() => {
                environmentsState.refresh();
                void refreshRelayEnvironments();
              }}
            />
          }
        >
          <View className="flex-row items-center gap-3.5 rounded-[24px] bg-grouped-card p-5">
            <SymbolView
              name="person.crop.circle"
              size={40}
              tintColorClassName="accent-foreground-muted"
              type="monochrome"
            />
            <View className="min-w-0 flex-1 gap-0.5">
              <Text className="font-t3-bold text-lg text-foreground" numberOfLines={1}>
                {account.displayName.trim() || gt`Signed in`}
              </Text>
              <Text className="text-sm text-foreground-muted" numberOfLines={1}>
                {gt`Signed in with TruSphere`}
              </Text>
            </View>
          </View>

          {error ? <Notice tone="danger" message={error} /> : null}

          <View className="gap-2">
            <Text className="px-2 font-t3-bold text-xs uppercase text-foreground-muted">
              {gt`Your computers`}
            </Text>
            <View className="overflow-hidden rounded-[24px] bg-grouped-card">
              {environmentsState.error ? (
                <View className="gap-2 p-5">
                  <Text className="font-t3-medium text-base text-foreground">
                    {gt`Could not load computers`}
                  </Text>
                  <Text className="text-sm text-foreground-muted">{environmentsState.error}</Text>
                </View>
              ) : environmentsState.data === null ? (
                <View className="flex-row items-center gap-3 p-5">
                  <AppActivityIndicator size="small" />
                  <Text className="text-sm text-foreground-muted">{gt`Loading computers…`}</Text>
                </View>
              ) : environmentsState.data.length === 0 ? (
                <View className="gap-1 p-5">
                  <Text className="font-t3-medium text-base text-foreground">
                    {gt`No computers connected yet`}
                  </Text>
                  <Text className="text-sm text-foreground-muted">
                    {gt`Sign in to The Hub on your computer and it will appear here automatically.`}
                  </Text>
                </View>
              ) : (
                environmentsState.data.map((environment, index) => (
                  <View
                    key={environment.environmentId}
                    className={
                      index > 0
                        ? "flex-row items-center gap-3 border-t border-border-subtle px-5 py-4"
                        : "flex-row items-center gap-3 px-5 py-4"
                    }
                  >
                    <View className="min-w-0 flex-1 gap-0.5">
                      <Text className="font-t3-medium text-base text-foreground" numberOfLines={1}>
                        {environment.label}
                      </Text>
                      <Text className="text-xs text-foreground-muted" numberOfLines={1}>
                        {linkedAtLabel(environment.linkedAt)}
                      </Text>
                    </View>
                    {deregisteringId === environment.environmentId ? (
                      <AppActivityIndicator size="small" />
                    ) : (
                      <Menu
                        actions={environmentMenuActions}
                        isAnchoredToRight
                        onPressAction={() => handleForgetEnvironment(environment)}
                      >
                        <Pressable
                          accessibilityLabel={gt`Actions for ${{ environment: environment.label }}`}
                          accessibilityRole="button"
                          disabled={deregisteringId !== null}
                          className="size-[30px] items-center justify-center active:opacity-60 disabled:opacity-50"
                        >
                          <View className="rotate-90">
                            <SymbolView
                              name="ellipsis"
                              size={18}
                              tintColorClassName="accent-foreground-muted"
                              type="monochrome"
                            />
                          </View>
                        </Pressable>
                      </Menu>
                    )}
                  </View>
                ))
              )}
            </View>
          </View>

          <Button
            fullWidth
            tone="danger"
            label={busy === "sign-out" ? gt`Signing out…` : gt`Sign out`}
            disabled={busy !== null}
            onPress={handleSignOut}
          />
        </ScreenScrollView>
      )}
    </View>
  );
}
