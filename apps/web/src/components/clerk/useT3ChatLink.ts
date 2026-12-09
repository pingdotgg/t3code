import { findErrorTraceId, thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { T3CHAT_LINK_REQUEST_TTL_SECONDS } from "@t3tools/contracts/relay";
import { msg } from "gt-react";
import { useEffect, useState } from "react";

import {
  createManagedRelayT3ChatLinkRequestCommand,
  unlinkManagedRelayT3ChatCommand,
  useManagedRelayT3ChatLink,
} from "../../cloud/managedRelayState";
import { m } from "../../i18n/messages";
import { readLocalApi } from "../../localApi";
import { useAtomCommand } from "../../state/use-atom-command";
import { toastManager } from "../ui/toast";

function reportFailure(title: string, cause: unknown) {
  const traceId = findErrorTraceId(cause);
  toastManager.add({
    type: "error",
    title,
    description: thrownErrorMessage(cause, m) ?? m(msg("Try again.")),
    data: traceId
      ? {
          secondaryActionProps: {
            children: m(msg("Copy trace ID")),
            onClick: () => void navigator.clipboard?.writeText(traceId),
          },
        }
      : undefined,
  });
}

/** Starts and removes the T3 Chat link that raises the T3 Connect tunnel cap. */
export function useT3ChatLink() {
  const linkState = useManagedRelayT3ChatLink();
  const createLinkRequest = useAtomCommand(createManagedRelayT3ChatLinkRequestCommand, {
    reportFailure: false,
  });
  const unlinkCommand = useAtomCommand(unlinkManagedRelayT3ChatCommand, { reportFailure: false });
  const [pending, setPending] = useState<"link" | "unlink" | null>(null);
  // Kept so a blocked popup still leaves the user a link to open.
  const [linkRequest, setLinkRequest] = useState<{
    readonly url: string;
    readonly expiresAtMillis: number;
  } | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drops the link when the relay's token expires
  useEffect(() => {
    if (!linkRequest) return;
    const timer = setTimeout(
      () => setLinkRequest(null),
      Math.max(0, linkRequest.expiresAtMillis - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [linkRequest]);

  const link = async () => {
    const accountId = linkState.accountId;
    if (!accountId || pending) return;
    setPending("link");
    const requestedAtMillis = Date.now();
    const result = await createLinkRequest({ accountId });
    if (result._tag === "Success") {
      setLinkRequest({
        url: result.value,
        expiresAtMillis: requestedAtMillis + T3CHAT_LINK_REQUEST_TTL_SECONDS * 1_000,
      });
      await readLocalApi()
        ?.shell.openExternal(result.value)
        .catch(() => undefined);
    } else if (!isAtomCommandInterrupted(result)) {
      reportFailure(m(msg("Could not start linking")), squashAtomCommandFailure(result));
    }
    setPending(null);
  };

  const unlink = async () => {
    const accountId = linkState.accountId;
    if (!accountId || pending) return;
    setPending("unlink");
    const result = await unlinkCommand({ accountId });
    if (result._tag === "Success") {
      setLinkRequest(null);
      linkState.refresh();
    } else if (!isAtomCommandInterrupted(result)) {
      reportFailure(m(msg("Could not unlink T3 Chat")), squashAtomCommandFailure(result));
    }
    setPending(null);
  };

  /** Refresh fallback for timers a sleeping or throttled tab delayed. */
  const forgetExpiredLink = () => {
    if (linkRequest && Date.now() >= linkRequest.expiresAtMillis) setLinkRequest(null);
  };

  return { linkState, pending, linkUrl: linkRequest?.url ?? null, link, unlink, forgetExpiredLink };
}
