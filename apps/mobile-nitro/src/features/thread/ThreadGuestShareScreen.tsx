import { useAtomValue } from "@effect/atom-react";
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
  canShareWithGuest,
} from "@t3tools/client-runtime/state/guest-share";
import { threadErrorText } from "@t3tools/client-runtime/state/threads";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  GuestShareMode,
  ScopedThreadRef,
  ThreadGuestShare,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { msg } from "gt-i18n";
import { useState } from "react";
import { useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { environmentServerConfigsAtom, useDeadlinePassed } from "../../state/threadList.ts";
import { environmentThreadDetails } from "../../state/threads.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { copyText, shareUrl, showAlert } from "../../ui/uikit.ts";
import { SegmentedControl } from "../../ui/SegmentedControl.tsx";
import { FieldRow } from "../settings/controls.tsx";

const PENDING_MESSAGES_NOTICE = msg(
  "Send or dismiss pending guest messages in the thread before creating a new link.",
);
const COPY_FEEDBACK_MS = 1200;

type CreateState =
  | { readonly status: "idle" }
  | { readonly status: "creating" }
  | { readonly status: "created"; readonly url: string; readonly share: ThreadGuestShare }
  | { readonly status: "failed"; readonly message: string };

/** apps/mobile's useCanShareWithGuest: may create links here, with the Guest links beta on. */
export function useCanShareWithGuest(environmentId: EnvironmentId): boolean {
  const permitted = useAtomValue(serverEnvironment.createGuestShare.permissionAtom(environmentId));
  return useAtomValue(environmentServerConfigsAtom, (configs) =>
    canShareWithGuest(permitted, configs.get(environmentId)),
  );
}

/** apps/mobile's ThreadGuestShareSheet: a one-time guest link for the thread. */
export function ThreadGuestShareScreen() {
  const theme = useTheme();
  const m = useMessages();
  const params = useRoute().params as DetailRoutes["ThreadGuestShare"];
  const { environmentId, threadId } = params;
  const [threadRef] = useState<ScopedThreadRef>(() => ({ environmentId, threadId }));
  // Read the share as the detail has it; from the thread list the detail loads only now.
  const thread = useAtomValue(environmentThreadDetails.threadAtom(threadRef));
  const threadDeleted = useAtomValue(
    environmentThreadDetails.statusAtom(threadRef),
    (status) => status === "deleted",
  );
  const threadLoadError = useAtomValue(environmentThreadDetails.errorAtom(threadRef));
  const guestShare = thread?.projection.thread.guestShare ?? null;
  const shareExpired = useDeadlinePassed(
    guestShare === null ? null : Date.parse(guestShare.expiresAt),
  );
  const activeShare = shareExpired ? null : guestShare;
  const hasPendingMessages =
    guestShare?.messages.some((message) => message.status === "pending") ?? false;
  const canCreate = useAtomValue(serverEnvironment.createGuestShare.permissionAtom(environmentId));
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
  const accessLabel = m(msg("Guest access"));
  const modeLabel = m(GUEST_SHARE_MODE_LABEL[mode]);
  const modeOptions = GUEST_SHARE_MODES.filter(
    (option) => supportsOptions || option !== "full-access",
  ).map((option) => ({
    id: option,
    group: "guest-access",
    title: m(GUEST_SHARE_MODE_LABEL[option]),
    subtitle: m(modeHints[option] ?? GUEST_SHARE_MODE_DESCRIPTION[option]),
    on: mode === option,
    disabled: modeHints[option] !== undefined,
  }));
  const [duration, setDuration] = useState("24");
  const [unit, setUnit] = useState<GuestDurationUnit>("hours");
  const durationMinutes = guestDurationMinutes(duration, unit);
  const unavailable =
    (!supportsModes && mode !== "review") ||
    (!supportsOptions && (mode === "full-access" || unit !== "hours" || duration !== "24")) ||
    modeHints[mode] !== undefined ||
    durationMinutes === null;
  const [state, setState] = useState<CreateState>({ status: "idle" });
  const [copiedAt, setCopiedAt] = useState<number | null>(null);
  const copyEnded = useDeadlinePassed(copiedAt === null ? null : copiedAt + COPY_FEEDBACK_MS);
  const copied = copiedAt !== null && !copyEnded;
  const creating = state.status === "creating";
  const threadLoaded = thread !== null;

  const create = async () => {
    if (creating || !canCreate || !threadLoaded || unavailable || durationMinutes === null) return;
    if (hasPendingMessages) {
      void showAlert(m(msg("Guest messages are waiting")), m(PENDING_MESSAGES_NOTICE));
      return;
    }
    setState({ status: "creating" });
    const result = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.createGuestShare,
      {
        environmentId,
        input: {
          threadId,
          ...(supportsModes ? { mode } : {}),
          ...(supportsOptions ? { durationMinutes } : {}),
        },
      },
      { reportFailure: false },
    );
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
      message: error instanceof Error ? error.message : mNow(msg("Could not create a guest link.")),
    });
  };

  const createdExpired = useDeadlinePassed(
    state.status === "created" ? Date.parse(state.share.expiresAt) : null,
  );
  // A link stays shown until the thread moves on past it, or a guest redeems it.
  const createdLink =
    state.status === "created" &&
    !createdExpired &&
    !threadDeleted &&
    (thread === null ||
      DateTime.toEpochMillis(thread.projection.thread.updatedAt) <
        Date.parse(state.share.createdAt) ||
      (activeShare?.id === state.share.id && activeShare.guestName === null))
      ? state
      : null;

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <ScrollPage gap={20} paddingTop={16} paddingBottom={24} paddingHorizontal={20}>
        {createdLink !== null ? (
          <>
            <View key="link" layout={{ gap: 8 }}>
              <Text fontSize={14} color={theme.foreground} numberOfLines={0}>
                {m(GUEST_SHARE_MODE_LABEL[createdLink.share.mode ?? "review"])}
              </Text>
              <View
                layout={{ padding: 14, borderWidth: 1 }}
                style={{
                  background: theme.inputBackground,
                  borderColor: theme.inputBorder,
                  cornerRadius: 16,
                }}
              >
                <Text fontSize={14} color={theme.foreground} numberOfLines={3}>
                  {createdLink.url}
                </Text>
              </View>
              <Text fontSize={12} color={theme.muted} numberOfLines={0} layout={{ paddingLeft: 4 }}>
                {m(msg("Send this single-use link to one person."))}
              </Text>
              <Text fontSize={12} color={theme.muted} numberOfLines={0} layout={{ paddingLeft: 4 }}>
                {m(
                  msg`Expires ${{ time: new Date(createdLink.share.expiresAt).toLocaleString() }}`,
                )}
              </Text>
            </View>
            <View key="actions" layout={{ flexDirection: "row", gap: 12 }}>
              <View layout={{ flex: 1 }}>
                <Button
                  label={copied ? m(msg("Copied")) : m(msg("Copy"))}
                  icon={copied ? "checkmark" : "doc.on.doc"}
                  fullWidth
                  onPress={() => {
                    copyText(createdLink.url);
                    setCopiedAt(Date.now());
                  }}
                />
              </View>
              <View layout={{ flex: 1 }}>
                <Button
                  label={m(msg("Share"))}
                  icon="square.and.arrow.up"
                  tone="primary"
                  fullWidth
                  onPress={() => shareUrl(createdLink.url)}
                />
              </View>
            </View>
          </>
        ) : (
          <>
            <View key="about" layout={{ flexDirection: "row", gap: 12 }}>
              <View
                layout={{
                  width: 40,
                  height: 40,
                  alignItems: "center",
                  justifyContent: "center",
                  borderWidth: 1,
                }}
                style={{ background: theme.card, borderColor: theme.border, cornerRadius: 20 }}
              >
                <Icon name="person.badge.plus" size={18} color={theme.foreground} />
              </View>
              <Text fontSize={14} color={theme.secondary} numberOfLines={0} layout={{ flex: 1 }}>
                {m(
                  msg(
                    "Guests can see this thread, including files, command output and the agent's reasoning.",
                  ),
                )}
              </Text>
            </View>
            {supportsModes ? (
              <GroupedSection
                key="access"
                title={accessLabel}
                footer={m(modeHints[mode] ?? GUEST_SHARE_MODE_DESCRIPTION[mode])}
              >
                <View>
                  <GroupedRow
                    title={modeLabel}
                    disabled={creating}
                    accessory={<Icon name="chevron.down" size={16} color={theme.chevron} />}
                  />
                  {creating ? null : (
                    <MenuOverlay
                      accessibilityTitle={`${accessLabel}, ${modeLabel}`}
                      items={modeOptions}
                      onSelect={(id) => {
                        const option = modeOptions.find((item) => item.id === id);
                        if (option && !option.disabled) setMode(option.id);
                      }}
                    />
                  )}
                </View>
              </GroupedSection>
            ) : (
              <Text fontSize={14} color={theme.secondary} numberOfLines={0}>
                {m(GUEST_SHARE_MODE_DESCRIPTION.review)}
              </Text>
            )}
            {supportsOptions ? (
              <GroupedSection
                key="duration"
                problem={durationMinutes === null ? m(GUEST_DURATION_ERROR) : undefined}
              >
                <FieldRow
                  label={m(GUEST_DURATION_LABEL)}
                  defaultValue={duration}
                  onChange={setDuration}
                  disabled={creating}
                />
                <View layout={{ paddingLeft: 16, paddingRight: 16, paddingBottom: 12 }}>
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
              </GroupedSection>
            ) : null}
            <View key="status" layout={{ gap: 6 }}>
              {activeShare !== null ? (
                <Text fontSize={14} color={theme.foreground} numberOfLines={0}>
                  {m(
                    msg`Current access: ${{ mode: m(GUEST_SHARE_MODE_LABEL[activeShare.mode ?? "review"]) }}`,
                  )}
                </Text>
              ) : null}
              <Text
                fontSize={14}
                color={threadLoaded ? theme.foreground : theme.muted}
                numberOfLines={0}
              >
                {!threadLoaded
                  ? threadDeleted
                    ? m(msg("This thread was deleted."))
                    : threadLoadError !== null
                      ? threadErrorText(threadLoadError, m)
                      : m(msg("Checking for an active link…"))
                  : activeShare !== null
                    ? activeShare.guestName !== null
                      ? m(
                          msg`${{ name: activeShare.guestName }} is a guest. A new link ends their access.`,
                        )
                      : m(msg("A guest link is active. A new link ends the current one."))
                    : supportsOptions
                      ? m(msg("Send this single-use link to one person."))
                      : m(msg("The link works once and expires in 24 hours."))}
              </Text>
              {activeShare !== null ? (
                <Text fontSize={14} color={theme.secondary} numberOfLines={0}>
                  {m(msg`Expires ${{ time: new Date(activeShare.expiresAt).toLocaleString() }}`)}
                </Text>
              ) : null}
              {hasPendingMessages ? (
                <Text fontSize={14} color={theme.muted} numberOfLines={0}>
                  {m(PENDING_MESSAGES_NOTICE)}
                </Text>
              ) : null}
              {state.status === "failed" ? (
                <Text fontSize={14} color={theme.danger} numberOfLines={0}>
                  {state.message}
                </Text>
              ) : null}
            </View>
            <Button
              key="create"
              label={
                creating
                  ? m(msg("Creating link…"))
                  : mode === "full-access"
                    ? m(msg("Create full access link"))
                    : state.status === "failed"
                      ? m(msg("Try again"))
                      : activeShare !== null
                        ? m(msg("Create new link"))
                        : m(msg("Create link"))
              }
              tone="primary"
              fullWidth
              disabled={
                creating || !canCreate || !threadLoaded || hasPendingMessages || unavailable
              }
              onPress={() => void create()}
            />
          </>
        )}
      </ScrollPage>
    </View>
  );
}
