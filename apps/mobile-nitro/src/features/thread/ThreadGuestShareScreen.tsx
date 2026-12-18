import { useAtomValue } from "@effect/atom-react";
import { canShareWithGuest } from "@t3tools/client-runtime/state/guest-share";
import { threadErrorText } from "@t3tools/client-runtime/state/threads";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  GuestShareAccess,
  ScopedThreadRef,
  ThreadGuestShare,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { msg } from "gt-i18n";
import { useEffect, useState } from "react";
import { useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { environmentServerConfigsAtom } from "../../state/threadList.ts";
import { environmentThreadDetails } from "../../state/threads.ts";
import { Button } from "../../ui/Button.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { SegmentedControl } from "../../ui/SegmentedControl.tsx";
import { useTheme } from "../../ui/theme.ts";
import { copyText, shareUrl, showAlert } from "../../ui/uikit.ts";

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

/** Flips once `deadlineMs` passes, like apps/mobile's useDeadlinePassed. */
function useDeadlinePassed(deadlineMs: number | null): boolean {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (deadlineMs === null || deadlineMs <= Date.now()) return;
    const timer = setTimeout(
      () => setNow(Date.now()),
      Math.min(deadlineMs - Date.now() + 50, 2 ** 31 - 1),
    );
    return () => clearTimeout(timer);
  }, [deadlineMs]);
  return deadlineMs !== null && deadlineMs <= now;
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
  // A full-access guest runs the agent, so the server also asks operate of whoever grants it.
  const canGrantFull = useAtomValue(
    serverEnvironment.createGuestShare.permissionAtom(environmentId, { threadId, access: "full" }),
  );
  const [state, setState] = useState<CreateState>({ status: "idle" });
  const [chosenAccess, setAccess] = useState<GuestShareAccess>("view");
  const access: GuestShareAccess = canGrantFull ? chosenAccess : "view";
  const canCreate = useAtomValue(
    serverEnvironment.createGuestShare.permissionAtom(environmentId, { threadId, access }),
  );
  const [copiedAt, setCopiedAt] = useState<number | null>(null);
  const copyEnded = useDeadlinePassed(copiedAt === null ? null : copiedAt + COPY_FEEDBACK_MS);
  const copied = copiedAt !== null && !copyEnded;
  const creating = state.status === "creating";
  const threadLoaded = thread !== null;

  const create = async () => {
    if (hasPendingMessages) {
      void showAlert(m(msg("Guest messages are waiting")), m(PENDING_MESSAGES_NOTICE));
      return;
    }
    setState({ status: "creating" });
    const result = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.createGuestShare,
      { environmentId, input: { threadId, access } },
      { reportFailure: false },
    );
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
              <Text fontSize={12} color={theme.muted} layout={{ paddingLeft: 4 }}>
                {m(msg("Send it to one person. It works once and expires in 24 hours."))}
              </Text>
              {createdLink.share.access === undefined ? (
                <Text
                  fontSize={12}
                  color={theme.muted}
                  numberOfLines={0}
                  layout={{ paddingLeft: 4 }}
                >
                  {m(
                    msg(
                      "This machine runs an older T3 Code, so each message the guest sends waits for your approval.",
                    ),
                  )}
                </Text>
              ) : null}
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
                    "The guest sees the thread as you do, including command output and the agent's reasoning. Only you can change who it is shared with or stop sharing.",
                  ),
                )}
              </Text>
            </View>
            <View key="access" layout={{ gap: 8 }}>
              <SegmentedControl
                options={[
                  {
                    value: "view" as const,
                    label: m(msg({ context: "guest link access level" })`Can view`),
                  },
                  ...(canGrantFull
                    ? [
                        {
                          value: "full" as const,
                          label: m(msg({ context: "guest link access level" })`Full access`),
                        },
                      ]
                    : []),
                ]}
                selected={access}
                onSelect={(value) => {
                  if (!creating) setAccess(value);
                }}
              />
              <Text fontSize={12} color={theme.muted} numberOfLines={0} layout={{ paddingLeft: 4 }}>
                {access === "full"
                  ? m(
                      msg(
                        "Sends messages to the agent, stops turns, and answers the agent's questions and approvals.",
                      ),
                    )
                  : m(msg("Watches the thread live. They cannot send messages or act on it."))}
              </Text>
              {access === "full" ? (
                <View
                  layout={{ flexDirection: "row", gap: 10, padding: 12, borderWidth: 1 }}
                  style={{
                    background: theme.warningBackground,
                    borderColor: theme.warningBorder,
                    cornerRadius: 14,
                  }}
                >
                  <Icon name="exclamationmark.triangle" size={14} color={theme.warningForeground} />
                  <Text
                    fontSize={13}
                    color={theme.warningForeground}
                    numberOfLines={0}
                    layout={{ flex: 1 }}
                  >
                    {m(
                      msg(
                        "The guest runs the agent on the thread's machine with the thread's permission mode, as you would. Share full access only with someone you trust with that machine.",
                      ),
                    )}
                  </Text>
                </View>
              ) : null}
            </View>
            <View key="status" layout={{ gap: 6 }}>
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
                    : m(msg("The link works once and expires in 24 hours."))}
              </Text>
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
                  : state.status === "failed"
                    ? m(msg("Try again"))
                    : activeShare !== null
                      ? m(msg("Create new link"))
                      : m(msg("Create link"))
              }
              tone="primary"
              fullWidth
              disabled={creating || !canCreate || !threadLoaded || hasPendingMessages}
              onPress={() => void create()}
            />
          </>
        )}
      </ScrollPage>
    </View>
  );
}
