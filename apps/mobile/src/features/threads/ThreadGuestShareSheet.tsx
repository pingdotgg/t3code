import { useAtomValue } from "@effect/atom-react";
import { useNavigation, usePreventRemove, type StaticScreenProps } from "@react-navigation/native";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  type EnvironmentId,
  GUEST_SHARE_MAX_GUESTS,
  GUEST_SHARE_TTL_MS,
  GUEST_SHARE_TTL_OPTIONS_MS,
  joinedGuestCount,
  parseGuestShareTokenBudget,
  type ThreadGuestShare,
  type ThreadId,
} from "@t3tools/contracts";
import { msg, T, useGT, useMessages } from "gt-react-native";
import * as DateTime from "effect/DateTime";
import { useMemo, useState } from "react";
import { Platform, ScrollView, Share, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppBar } from "../../components/ui/AppBar";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ListSection } from "../../components/ui/ListSection";
import { ListToggleRow } from "../../components/ui/ListToggleRow";
import { NumberField } from "../../components/ui/NumberField";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { useDeadlinePassed } from "../../lib/clock";
import { tryCopyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { NativeStackScreenOptions } from "../../native/StackHeader";
import { serverEnvironment } from "../../state/server";
import { environmentThreadDetails } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useThreadGuestShare } from "./ThreadGuestShareBar";

const TITLE = msg("Share with guest");
const COPY_FEEDBACK_DURATION_MS = 1200;
const PENDING_MESSAGES_NOTICE = msg(
  "Send or dismiss pending guest messages in the thread before creating a new link.",
);

type CreateState =
  | { readonly status: "idle" }
  | { readonly status: "creating" }
  | { readonly status: "created"; readonly url: string; readonly share: ThreadGuestShare }
  | { readonly status: "failed"; readonly message: string };

function guestShareTtlLabel(ttlMs: number, gt: ReturnType<typeof useGT>): string {
  const hours = ttlMs / (60 * 60 * 1000);
  if (hours === 1) return gt`1 hour`;
  if (hours === 24) return gt`24 hours`;
  return gt`${{ days: hours / 24 }} days`;
}

type GuestShareTarget = { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };

export function ThreadGuestShareSheet({ route }: StaticScreenProps<GuestShareTarget>) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const { environmentId, threadId } = route.params;
  const threadRef = useMemo(
    () => scopeThreadRef(environmentId, threadId),
    [environmentId, threadId],
  );
  const guestShare = useThreadGuestShare(threadRef);
  const shareExpired = useDeadlinePassed(
    guestShare === null ? null : Date.parse(guestShare.expiresAt),
  );
  const activeShare = shareExpired ? null : guestShare;
  const hasPendingMessages =
    guestShare?.messages.some((message) => message.status === "pending") ?? false;
  // From the thread list the detail loads only now; until it does, an active link is unknown and a
  // new link would end it without the warning.
  const thread = useAtomValue(environmentThreadDetails.threadAtom(threadRef));
  const threadLoaded = thread !== null;
  const threadDeleted = useAtomValue(
    environmentThreadDetails.statusAtom(threadRef),
    (status) => status === "deleted",
  );
  const threadLoadError = useAtomValue(environmentThreadDetails.errorAtom(threadRef));
  const canCreate = useAtomValue(serverEnvironment.createGuestShare.permissionAtom(environmentId));
  const createGuestShare = useAtomCommand(serverEnvironment.createGuestShare, {
    reportFailure: false,
  });
  const [state, setState] = useState<CreateState>({ status: "idle" });
  const [ttlMs, setTtlMs] = useState<number>(GUEST_SHARE_TTL_MS);
  const [maxGuests, setMaxGuests] = useState(1);
  const [autoSend, setAutoSend] = useState(false);
  const [tokenBudgetText, setTokenBudgetText] = useState("");
  const tokenBudget = parseGuestShareTokenBudget(tokenBudgetText);
  const budget = tokenBudget.ok ? tokenBudget.value : undefined;
  // Auto-send lets guests run the agent, so it only counts with a budget.
  const sendsAutomatically = autoSend && budget !== undefined;
  const [copiedAtMs, setCopiedAtMs] = useState<number | null>(null);
  const copyFeedbackEnded = useDeadlinePassed(
    copiedAtMs === null ? null : copiedAtMs + COPY_FEEDBACK_DURATION_MS,
  );
  const copied = copiedAtMs !== null && !copyFeedbackEnded;
  const creating = state.status === "creating";
  const close = () => navigation.goBack();
  // The link is shown only once, so any dismiss mid-request (swipe, header, Android back) would lose it.
  usePreventRemove(creating, () => {});

  const create = async () => {
    if (hasPendingMessages) {
      Dialog.alert(gt`Guest messages are waiting`, m(PENDING_MESSAGES_NOTICE));
      return;
    }
    setState({ status: "creating" });
    const result = await createGuestShare({
      environmentId,
      input: {
        threadId,
        ttlMs,
        maxGuests,
        autoSend: sendsAutomatically,
        ...(budget === undefined ? {} : { tokenBudget: budget }),
      },
    });
    if (result._tag === "Success") {
      setState({ status: "created", url: result.value.url, share: result.value.share });
      return;
    }
    if (isAtomCommandInterrupted(result)) {
      setState({ status: "idle" });
      return;
    }
    const error = squashAtomCommandFailure(result);
    setState({
      status: "failed",
      message: error instanceof Error ? error.message : gt`Could not create a guest link.`,
    });
  };

  const copy = async (url: string) => {
    if (!(await tryCopyTextWithHaptic(url, { target: "guest link" }))) {
      Dialog.alert(gt`Could not copy`, gt`Try again.`);
      return;
    }
    setCopiedAtMs(Date.now());
  };

  const share = (url: string) => {
    // Android ignores `url`; iOS turns a `message` URL into plain text instead of a link preview.
    Share.share(Platform.OS === "ios" ? { url } : { message: url }).catch((cause: unknown) => {
      console.error("Failed to share guest link.", cause);
      Dialog.alert(gt`Could not share the link`, gt`Copy it instead.`);
    });
  };

  const createdShareExpired = useDeadlinePassed(
    state.status === "created" ? Date.parse(state.share.expiresAt) : null,
  );
  const createdLink =
    state.status === "created" &&
    !createdShareExpired &&
    !threadDeleted &&
    (thread === null ||
      DateTime.toEpochMillis(thread.projection.thread.updatedAt) <
        Date.parse(state.share.createdAt) ||
      (activeShare?.id === state.share.id &&
        joinedGuestCount(activeShare) < (activeShare.maxGuests ?? 1)))
      ? state
      : null;

  const content = (
    <ScrollView
      nestedScrollEnabled
      className="flex-1"
      contentInsetAdjustmentBehavior={Platform.OS === "ios" ? "automatic" : "never"}
      contentContainerClassName="gap-5 px-5 pt-4"
      contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 16) + 8 }}
    >
      {createdLink !== null ? (
        <>
          <View className="gap-2">
            <View className="rounded-2xl border border-input-border bg-input px-3.5 py-3">
              <Text selectable numberOfLines={3} className="text-sm text-foreground">
                {createdLink.url}
              </Text>
            </View>
            <Text className="px-1 text-xs text-foreground-muted">
              {(createdLink.share.maxGuests ?? 1) > 1
                ? gt`Up to ${{ count: createdLink.share.maxGuests ?? 1 }} people can join, each with their own name.`
                : gt`Send it to one person. It works once.`}
            </Text>
          </View>
          <View className="flex-row gap-3">
            <View className="flex-1">
              <Button
                label={copied ? gt`Copied` : gt`Copy`}
                icon={copied ? "checkmark" : "doc.on.doc"}
                fullWidth
                onPress={() => void copy(createdLink.url)}
              />
            </View>
            <View className="flex-1">
              <Button
                label={gt`Share`}
                icon="square.and.arrow.up"
                tone="primary"
                fullWidth
                onPress={() => share(createdLink.url)}
              />
            </View>
          </View>
        </>
      ) : (
        <>
          <View className="flex-row gap-3">
            <View className="size-10 items-center justify-center rounded-full border border-border bg-card">
              <SymbolView
                name="person.badge.plus"
                size={18}
                tintColorClassName="accent-foreground"
              />
            </View>
            <Text className="min-w-0 flex-1 text-sm leading-normal text-foreground-secondary">
              <T>
                Guests see the thread as you do, including command output and the agent's reasoning.
              </T>
            </Text>
          </View>
          <View className="gap-1.5">
            {!threadLoaded ? (
              <Text className="text-sm text-foreground-muted">
                {threadDeleted
                  ? gt`This thread was deleted.`
                  : (threadLoadError ?? gt`Checking for an active link…`)}
              </Text>
            ) : activeShare !== null ? (
              <Text className="text-sm text-foreground">
                {activeShare.guestName !== null
                  ? gt`${{ name: activeShare.guestName }} is a guest. A new link ends their access.`
                  : gt`A guest link is active. A new link ends the current one.`}
              </Text>
            ) : null}
            {hasPendingMessages ? (
              <Text className="text-sm text-foreground-muted">{m(PENDING_MESSAGES_NOTICE)}</Text>
            ) : null}
            {state.status === "failed" ? (
              <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
                {state.message}
              </Text>
            ) : null}
          </View>
          <ListSection title={gt`Expires in`}>
            <View className="p-2">
              <SegmentedControl
                size="compact"
                variant="card"
                options={GUEST_SHARE_TTL_OPTIONS_MS.map((value) => ({
                  value,
                  label: guestShareTtlLabel(value, gt),
                }))}
                selected={ttlMs}
                onSelect={setTtlMs}
              />
            </View>
          </ListSection>
          <ListSection>
            <View className="min-h-14 flex-row items-center gap-3 px-4 py-3">
              <View className="min-w-0 flex-1">
                <Text className="text-base text-foreground">
                  <T>Guests</T>
                </Text>
                <Text className="text-xs text-foreground-muted">
                  <T>How many people can join, each with their own name.</T>
                </Text>
              </View>
              <NumberField
                label={gt`Number of guests`}
                min={1}
                max={GUEST_SHARE_MAX_GUESTS}
                value={maxGuests}
                onValueChange={setMaxGuests}
              />
            </View>
            <View className="gap-1 border-t border-border-subtle px-4 py-3">
              <Text className="text-base text-foreground">
                <T>Token budget</T>
              </Text>
              <TextInput
                accessibilityLabel={gt`Token budget`}
                value={tokenBudgetText}
                onChangeText={setTokenBudgetText}
                keyboardType="number-pad"
                placeholder={gt`No limit`}
                placeholderTextColorClassName="accent-foreground-muted"
                className="min-h-8 font-sans text-base text-foreground"
              />
              {tokenBudget.ok ? null : (
                <Text accessibilityRole="alert" className="text-xs text-danger-foreground">
                  {gt`Enter a whole number of tokens above zero, or leave it empty.`}
                </Text>
              )}
            </View>
            <ListToggleRow
              label={gt`Send guest messages automatically`}
              description={
                budget === undefined
                  ? gt`Set a token budget to send guest messages automatically.`
                  : sendsAutomatically
                    ? gt`Messages run without your review, in this thread's permission mode.`
                    : gt`Each message waits for you to send or dismiss it.`
              }
              disabled={budget === undefined}
              value={sendsAutomatically}
              onValueChange={setAutoSend}
            />
          </ListSection>
          <Button
            label={
              creating
                ? gt`Creating link…`
                : state.status === "failed"
                  ? gt`Try again`
                  : activeShare !== null
                    ? gt`Create new link`
                    : gt`Create link`
            }
            tone="primary"
            fullWidth
            loading={creating}
            disabled={!canCreate || !threadLoaded || hasPendingMessages || !tokenBudget.ok}
            onPress={() => void create()}
          />
        </>
      )}
    </ScrollView>
  );

  if (Platform.OS === "ios") {
    return (
      <View collapsable={false} className="flex-1 bg-sheet">
        <SheetHeader
          presentation="native"
          title={m(TITLE)}
          onClose={close}
          dismissDisabled={creating}
        />
        {content}
      </View>
    );
  }

  return (
    <View collapsable={false} className="flex-1 bg-header">
      <NativeStackScreenOptions options={{ sheetCornerRadius: 28 }} />
      <AppBar sheet title={m(TITLE)} hideBottomBorder onBack={close} />
      <ScreenContent>{content}</ScreenContent>
    </View>
  );
}
