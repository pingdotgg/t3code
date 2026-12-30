import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { useInPickedMode } from "../../state/use-picked-mode";
import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { GuestShareId } from "@t3tools/contracts/baseSchemas";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ThreadGuestMessage, ThreadGuestShare } from "@t3tools/contracts/guestShare";
import * as Atom from "effect/reactivity/Atom";
import { type M, useMessages, msg, useGT } from "gt-react-native";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import { View } from "react-native";

import { Button } from "../../components/ui/Button";
import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import * as Dialog from "../../components/ui/Dialog";
import { useEnvironmentScope } from "../../state/session";
import { environmentThreadDetails, threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { GUEST_PENDING_BUBBLE_CLASS_NAME, GuestMessageName } from "./guestMessageStyle";

const NO_GUEST_SHARE_ATOM = Atom.make<ThreadGuestShare | null>(null);

function guestShareAtom(ref: ScopedThreadRef) {
  let previous: ThreadGuestShare | null = null;
  return Atom.make((get) => {
    const next =
      get(environmentThreadDetails.quietThreadAtom(ref))?.projection.thread.guestShare ?? null;
    // The thread record is replaced on unrelated updates; only share changes matter here.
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

function alertOnFailure(failureTitle: string, result: AtomCommandResult<unknown, unknown>, m: M) {
  if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
    const error = squashAtomCommandFailure(result);
    Dialog.alert(failureTitle, errorDisplayMessage(error, m) ?? m(msg("Try again.")));
  }
}

/** Asks, then ends the thread's guest link. */
export function useStopGuestSharing(onStopped?: (threadRef: ScopedThreadRef) => void) {
  const gt = useGT();
  const m = useMessages();
  const closeGuestShare = useAtomCommand(threadEnvironment.closeGuestShare, "stop guest sharing");
  const [busy, setBusy] = useState(false);
  const stopSharing = ({ environmentId, threadId }: ScopedThreadRef, shareId: GuestShareId) =>
    Dialog.confirm({
      title: gt`Stop sharing?`,
      message: gt`The guest loses access and the link stops working.`,
      confirmText: gt`Stop sharing`,
      destructive: true,
      onConfirm: () => {
        if (busy) return;
        setBusy(true);
        void closeGuestShare({ environmentId, input: { threadId, shareId } }).then((result) => {
          setBusy(false);
          if (result._tag === "Success") onStopped?.({ environmentId, threadId });
          alertOnFailure(gt`Could not stop sharing`, result, m);
        });
      },
    });
  return { stopSharing, busy };
}

/**
 * Owner controls for a guest link, above the composer: who the link is for and a way to stop
 * sharing. Links are created from the thread's menu, see `ThreadGuestShareSheet`. Waiting
 * messages show in the feed, see `ThreadGuestPendingMessage`.
 */
export function ThreadGuestShareBar(props: {
  readonly threadRef: ScopedThreadRef | null;
  readonly canOperateThread: boolean;
}) {
  const { threadRef } = props;
  const gt = useGT();
  const share = useThreadGuestShare(threadRef);
  const { stopSharing, busy } = useStopGuestSharing();
  // The server keeps an expired link so waiting messages stay resolvable; the label flips when
  // it expires.
  // Keyed by the expiry, so a replaced link (even one already expired) gets its own timer.
  const [expiredAt, setExpiredAt] = useState<string | null>(null);
  const expiresAt = share?.expiresAt;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- arms a timer that flips the share label when the guest link expires
  useEffect(() => {
    if (expiresAt === undefined) return;
    const timer = setTimeout(
      () => setExpiredAt(expiresAt),
      Math.max(0, Date.parse(expiresAt) - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [expiresAt]);
  if (threadRef === null || !share) return null;

  return (
    <View className="flex-row items-center gap-2 px-4 pb-2">
      <SymbolView name="person.2" size={12} tintColorClassName="accent-foreground-muted" />
      <Text className="min-w-0 flex-1 text-xs text-foreground-muted" numberOfLines={1}>
        {expiredAt === share.expiresAt
          ? gt`Guest link expired`
          : share.guestName === null
            ? gt`Guest link active`
            : gt`${{ guestName: share.guestName }} is a guest`}
      </Text>
      <Button
        label={gt`Stop sharing`}
        tone="text"
        disabled={busy || !props.canOperateThread}
        onPress={() => stopSharing(threadRef, share.id)}
      />
    </View>
  );
}

/**
 * One guest message waiting at the end of the feed until the owner sends or dismisses it. Sent
 * ones then show in the feed as user messages with the guest's name.
 */
export function ThreadGuestPendingMessage(props: {
  readonly threadRef: ScopedThreadRef;
  readonly guestName: string;
  readonly message: ThreadGuestMessage;
  readonly bubbleMaxWidth: number | `${number}%`;
  /** The feed's own attachment rendering, so the owner sees the files before Send. */
  readonly renderAttachments: (attachments: ReadonlyArray<ChatAttachment>) => ReactNode;
}) {
  const m = useMessages();
  const { threadRef, guestName, message } = props;
  const gt = useGT();
  const canOperate = useEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope);
  const resolveGuestMessage = useAtomCommand(
    threadEnvironment.resolveGuestMessage,
    "resolve guest message",
  );
  // One request at a time: a second tap while the first is in flight would double-send.
  const [busy, setBusy] = useState(false);

  const inPickedMode = useInPickedMode(threadRef);

  const resolve = async (decision: "send" | "dismiss") => {
    if (busy) return;
    setBusy(true);
    const settle = (runtimeMode?: RuntimeMode) =>
      resolveGuestMessage({
        environmentId: threadRef.environmentId,
        input: {
          threadId: threadRef.threadId,
          guestMessageId: message.id,
          decision,
          runtimeMode,
          creationSource: "mobile",
        },
      });
    const result = await (decision === "send" ? inPickedMode(settle) : settle());
    setBusy(false);
    alertOnFailure(
      decision === "send" ? gt`Could not send guest message` : gt`Could not dismiss guest message`,
      result,
      m,
    );
  };

  return (
    <View className="items-end pb-5">
      <GuestMessageName name={guestName} />
      <View className={GUEST_PENDING_BUBBLE_CLASS_NAME} style={{ maxWidth: props.bubbleMaxWidth }}>
        {message.text ? (
          <Text selectable className="text-base text-foreground">
            {message.text}
          </Text>
        ) : null}
        {props.renderAttachments(message.attachments ?? [])}
      </View>
      {canOperate ? (
        <View className="mt-1.5 flex-row gap-2">
          <Button
            label={gt`Dismiss`}
            tone="secondary"
            accessibilityLabel={gt`Dismiss message from ${{ guestName }}`}
            disabled={busy}
            onPress={() => void resolve("dismiss")}
          />
          <Button
            label={gt({ context: "verb, button" })`Send`}
            tone="primary"
            accessibilityLabel={gt`Send message from ${{ guestName }}`}
            disabled={busy}
            onPress={() => void resolve("send")}
          />
        </View>
      ) : null}
    </View>
  );
}
