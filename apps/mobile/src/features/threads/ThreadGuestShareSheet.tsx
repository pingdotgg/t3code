import { useAtomValue } from "@effect/atom-react";
import { useNavigation, usePreventRemove, type StaticScreenProps } from "@react-navigation/native";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  GUEST_DURATION_ERROR,
  GUEST_DURATION_LABEL,
  GUEST_DURATION_UNIT_LABEL,
  GUEST_DURATION_UNITS,
  type GuestDurationUnit,
  GUEST_SHARE_MODE_DESCRIPTION,
  GUEST_SHARE_MODE_LABEL,
  GUEST_SHARE_MODES,
  getGuestDirectModeHint,
  getGuestFullAccessHint,
  guestDurationMinutes,
  guestLinkMatchesRequest,
} from "@t3tools/client-runtime/state/guest-share";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { threadErrorText } from "@t3tools/client-runtime/state/threads";
import type { EnvironmentId, GuestShareMode, ThreadGuestShare, ThreadId } from "@t3tools/contracts";
import { msg, T, useGT, useMessages } from "gt-react-native";
import * as DateTime from "effect/DateTime";
import { useMemo, useState } from "react";
import { Platform, ScrollView, Share, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppBar } from "../../components/ui/AppBar";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListSection } from "../../components/ui/ListSection";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { useDeadlinePassed } from "../../lib/clock";
import { tryCopyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { NativeStackScreenOptions } from "../../native/StackHeader";
import { environmentServerConfigsAtom, serverEnvironment } from "../../state/server";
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
  const supportsModes = useAtomValue(
    environmentServerConfigsAtom,
    (configs) => configs.get(environmentId)?.supportsGuestShareModes === true,
  );
  const supportsOptions = useAtomValue(
    environmentServerConfigsAtom,
    (configs) => configs.get(environmentId)?.supportsGuestShareOptions === true,
  );
  const canCreateDirect = useAtomValue(
    serverEnvironment.createGuestShare.permissionAtom(environmentId, { threadId, mode: "direct" }),
  );
  const canCreateFullAccess = useAtomValue(
    serverEnvironment.createGuestShare.permissionAtom(environmentId, {
      threadId,
      mode: "full-access",
    }),
  );
  const runtimeMode = thread?.projection.thread.runtimeMode;
  const modeHints = {
    "read-only": undefined,
    review: undefined,
    direct: getGuestDirectModeHint(canCreateDirect, runtimeMode),
    "full-access": getGuestFullAccessHint(canCreateFullAccess, runtimeMode),
  };
  const [mode, setMode] = useState<GuestShareMode>("review");
  const [duration, setDuration] = useState("24");
  const [unit, setUnit] = useState<GuestDurationUnit>("hours");
  const durationMinutes = guestDurationMinutes(duration, unit);
  const unavailable =
    (!supportsModes && mode !== "review") ||
    (!supportsOptions && (mode === "full-access" || unit !== "hours" || duration !== "24")) ||
    modeHints[mode] !== undefined ||
    durationMinutes === null;
  const [state, setState] = useState<CreateState>({ status: "idle" });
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
    if (creating || !canCreate || !threadLoaded || unavailable || durationMinutes === null) return;
    if (hasPendingMessages) {
      Dialog.alert(gt`Guest messages are waiting`, m(PENDING_MESSAGES_NOTICE));
      return;
    }
    setState({ status: "creating" });
    const result = await createGuestShare({
      environmentId,
      input: {
        threadId,
        ...(supportsModes ? { mode } : {}),
        ...(supportsOptions ? { durationMinutes } : {}),
      },
    });
    if (result._tag === "Success") {
      if (!guestLinkMatchesRequest(result.value.share, mode, durationMinutes)) {
        setState({
          status: "failed",
          message: m(msg("Update the host to use these sharing options.")),
        });
        return;
      }
      setMode("review");
      setDuration("24");
      setUnit("hours");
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
      (activeShare?.id === state.share.id && activeShare.guestName === null))
      ? state
      : null;

  const content = (
    <ScrollView
      nestedScrollEnabled
      keyboardShouldPersistTaps="handled"
      className="flex-1"
      contentInsetAdjustmentBehavior={Platform.OS === "ios" ? "automatic" : "never"}
      contentContainerClassName="gap-5 px-5 pt-4"
      contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 16) + 8 }}
    >
      {createdLink !== null ? (
        <>
          <View className="gap-2">
            <Text className="text-sm text-foreground">
              {m(GUEST_SHARE_MODE_LABEL[createdLink.share.mode ?? "review"])}
            </Text>
            <View className="rounded-2xl border border-input-border bg-input px-3.5 py-3">
              <Text selectable numberOfLines={3} className="text-sm text-foreground">
                {createdLink.url}
              </Text>
            </View>
            <Text className="px-1 text-xs text-foreground-muted">
              {m(msg("Send this single-use link to one person."))}
            </Text>
            <Text className="px-1 text-xs text-foreground-muted">
              {m(msg`Expires ${{ time: new Date(createdLink.share.expiresAt).toLocaleString() }}`)}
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
              {m(
                msg(
                  "Guests can see this thread, including files, command output and the agent's reasoning.",
                ),
              )}
            </Text>
          </View>
          {supportsModes ? (
            <ListSection title={m(msg("Guest access"))} separated>
              {GUEST_SHARE_MODES.filter(
                (option) => supportsOptions || option !== "full-access",
              ).map((option) => (
                <ListChoiceRow
                  key={option}
                  label={m(GUEST_SHARE_MODE_LABEL[option])}
                  description={m(modeHints[option] ?? GUEST_SHARE_MODE_DESCRIPTION[option])}
                  selected={mode === option}
                  disabled={creating || modeHints[option] !== undefined}
                  onPress={() => setMode(option)}
                />
              ))}
            </ListSection>
          ) : (
            <Text className="text-sm text-foreground-secondary">
              {m(GUEST_SHARE_MODE_DESCRIPTION.review)}
            </Text>
          )}
          {supportsOptions ? (
            <ListSection
              title={m(GUEST_DURATION_LABEL)}
              problem={durationMinutes === null ? m(GUEST_DURATION_ERROR) : undefined}
            >
              <View className="gap-2 px-4 py-3">
                <AppTextInput
                  accessibilityLabel={m(GUEST_DURATION_LABEL)}
                  keyboardType="number-pad"
                  value={duration}
                  onChangeText={setDuration}
                  editable={!creating}
                  selectTextOnFocus
                />
                <SegmentedControl
                  options={GUEST_DURATION_UNITS.map((value) => ({
                    value,
                    label: m(GUEST_DURATION_UNIT_LABEL[value]),
                  }))}
                  selected={unit}
                  onSelect={(value) => {
                    if (!creating) setUnit(value);
                  }}
                />
              </View>
            </ListSection>
          ) : null}
          <View className="gap-1.5">
            {activeShare !== null ? (
              <Text className="text-sm text-foreground">
                {m(
                  msg`Current access: ${{ mode: m(GUEST_SHARE_MODE_LABEL[activeShare.mode ?? "review"]) }}`,
                )}
              </Text>
            ) : null}
            {!threadLoaded ? (
              <Text className="text-sm text-foreground-muted">
                {threadDeleted
                  ? gt`This thread was deleted.`
                  : threadLoadError !== null
                    ? threadErrorText(threadLoadError, m)
                    : gt`Checking for an active link…`}
              </Text>
            ) : activeShare !== null ? (
              <Text className="text-sm text-foreground">
                {activeShare.guestName !== null
                  ? gt`${{ name: activeShare.guestName }} is a guest. A new link ends their access.`
                  : gt`A guest link is active. A new link ends the current one.`}
              </Text>
            ) : (
              <Text className="text-sm text-foreground">
                {supportsOptions ? (
                  m(msg("Send this single-use link to one person."))
                ) : (
                  <T>The link works once and expires in 24 hours.</T>
                )}
              </Text>
            )}
            {activeShare !== null ? (
              <Text className="text-sm text-foreground-secondary">
                {m(msg`Expires ${{ time: new Date(activeShare.expiresAt).toLocaleString() }}`)}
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
          <Button
            label={
              creating
                ? gt`Creating link…`
                : mode === "full-access"
                  ? m(msg("Create full access link"))
                  : state.status === "failed"
                    ? gt`Try again`
                    : activeShare !== null
                      ? gt`Create new link`
                      : gt`Create link`
            }
            tone="primary"
            fullWidth
            loading={creating}
            disabled={!canCreate || !threadLoaded || hasPendingMessages || unavailable}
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
