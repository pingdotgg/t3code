import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { GuestShareId } from "@t3tools/contracts/baseSchemas";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ThreadGuestMessage, ThreadGuestShare } from "@t3tools/contracts/guestShare";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import { Text, View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { useEnvironmentScope } from "../../state/server.ts";
import { environmentThreadDetails, inPickedMode, threadEnvironment } from "../../state/threads.ts";
import { Button } from "../../ui/Button.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert, confirm } from "../../ui/uikit.ts";
import { GuestMessageName, guestPendingBorderColor } from "./guestMessageStyle.tsx";

const NO_GUEST_SHARE_ATOM = Atom.make<ThreadGuestShare | null>(null);

function guestShareAtom(ref: ScopedThreadRef) {
  let previous: ThreadGuestShare | null = null;
  return Atom.make((get) => {
    const next =
      get(environmentThreadDetails.quietThreadAtom(ref))?.projection.thread.guestShare ?? null;
    if (next === previous) return previous;
    if (JSON.stringify(next) !== JSON.stringify(previous)) previous = next;
    return previous;
  });
}

export function useThreadGuestShare(threadRef: ScopedThreadRef | null): ThreadGuestShare | null {
  const shareAtom = useMemo(
    () => (threadRef === null ? NO_GUEST_SHARE_ATOM : guestShareAtom(threadRef)),
    [threadRef],
  );
  return useAtomValue(shareAtom);
}

function alertOnFailure(failureTitle: string, result: AtomCommandResult<unknown, unknown>) {
  if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
    const error = squashAtomCommandFailure(result);
    alert(failureTitle, errorDisplayMessage(error, mNow) ?? mNow(msg("Try again.")));
  }
}

/** apps/mobile's useStopGuestSharing: asks, then ends the thread's guest link. */
export function useStopGuestSharing(onStopped?: (threadRef: ScopedThreadRef) => void) {
  const m = useMessages();
  const [busy, setBusy] = useState(false);
  const stopSharing = async (
    { environmentId, threadId }: ScopedThreadRef,
    shareId: GuestShareId,
  ) => {
    if (busy) return;
    const confirmed = await confirm({
      title: m(msg("Stop sharing?")),
      message: m(msg("The guest loses access and the link stops working.")),
      confirmText: m(msg("Stop sharing")),
      destructive: true,
    });
    if (!confirmed) return;
    setBusy(true);
    const result = await runAtomCommand(
      appAtomRegistry,
      threadEnvironment.closeGuestShare,
      { environmentId, input: { threadId, shareId } },
      { reportFailure: false },
    );
    setBusy(false);
    if (result._tag === "Success") onStopped?.({ environmentId, threadId });
    alertOnFailure(mNow(msg("Could not stop sharing")), result);
  };
  return { stopSharing, busy };
}

/**
 * apps/mobile's ThreadGuestShareBar: owner controls for an active guest link above the composer.
 */
export function ThreadGuestShareBar(props: {
  readonly threadRef: ScopedThreadRef;
  readonly canOperateThread: boolean;
}) {
  const { threadRef } = props;
  const theme = useTheme();
  const m = useMessages();
  const share = useThreadGuestShare(threadRef);
  const { stopSharing, busy } = useStopGuestSharing();
  const [expiredAt, setExpiredAt] = useState<string | null>(null);
  const expiresAt = share?.expiresAt;

  useEffect(() => {
    if (expiresAt === undefined) return;
    const timer = setTimeout(
      () => setExpiredAt(expiresAt),
      Math.max(0, Date.parse(expiresAt) - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [expiresAt]);

  if (!share) return null;

  return (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        paddingLeft: 4,
        paddingRight: 4,
        paddingBottom: 4,
      }}
    >
      <Icon name="person.2" size={12} color={theme.muted} />
      <Text
        fontSize={12}
        color={theme.muted}
        numberOfLines={1}
        iosRenderer="label"
        layout={{ flex: 1, minWidth: 0 }}
      >
        {expiredAt === share.expiresAt
          ? m(msg("Guest link expired"))
          : share.guestName === null
            ? m(msg("Guest link active"))
            : m(msg`${{ guestName: share.guestName }} is a guest`)}
      </Text>
      <Button
        label={m(msg("Stop sharing"))}
        tone="text"
        compact
        disabled={busy || !props.canOperateThread}
        onPress={() => void stopSharing(threadRef, share.id)}
      />
    </View>
  );
}

/**
 * apps/mobile's ThreadGuestPendingMessage: one guest message waiting at the end of the feed until
 * the owner sends or dismisses it.
 */
export function ThreadGuestPendingMessage(props: {
  readonly threadRef: ScopedThreadRef;
  readonly guestName: string;
  readonly message: ThreadGuestMessage;
  readonly renderAttachments: (attachments: ReadonlyArray<ChatAttachment>) => ReactNode;
}) {
  const { threadRef, guestName, message } = props;
  const theme = useTheme();
  const m = useMessages();
  const canOperate = useEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope);
  const [busy, setBusy] = useState(false);

  const resolve = async (decision: "send" | "dismiss") => {
    if (busy) return;
    setBusy(true);
    const settle = (runtimeMode?: RuntimeMode) =>
      runAtomCommand(
        appAtomRegistry,
        threadEnvironment.resolveGuestMessage,
        {
          environmentId: threadRef.environmentId,
          input: {
            threadId: threadRef.threadId,
            guestMessageId: message.id,
            decision,
            runtimeMode,
            creationSource: "mobile",
          },
        },
        { reportFailure: false },
      );
    const result = await (decision === "send" ? inPickedMode(threadRef, settle) : settle());
    setBusy(false);
    alertOnFailure(
      decision === "send"
        ? mNow(msg("Could not send guest message"))
        : mNow(msg("Could not dismiss guest message")),
      result,
    );
  };

  return (
    <View
      layout={{
        paddingLeft: 56,
        paddingRight: 16,
        paddingTop: 8,
        paddingBottom: 16,
        alignItems: "flex-end",
        gap: 6,
      }}
    >
      <GuestMessageName name={guestName} />
      <View
        layout={{
          gap: 8,
          paddingLeft: 14,
          paddingRight: 14,
          paddingTop: 10,
          paddingBottom: 10,
          borderWidth: 1,
        }}
        style={{
          borderColor: guestPendingBorderColor(theme.appearance),
          cornerRadius: 20,
        }}
      >
        {message.text ? (
          <Text fontSize={16} lineHeight={22} color={theme.foreground}>
            {message.text}
          </Text>
        ) : null}
        {props.renderAttachments(message.attachments ?? [])}
      </View>
      {canOperate ? (
        <View layout={{ flexDirection: "row", gap: 8 }}>
          <Button
            label={m(msg("Dismiss"))}
            tone="secondary"
            compact
            disabled={busy}
            onPress={() => void resolve("dismiss")}
          />
          <Button
            label={m(msg({ context: "verb, button" })`Send`)}
            tone="primary"
            compact
            disabled={busy}
            onPress={() => void resolve("send")}
          />
        </View>
      ) : null}
    </View>
  );
}
