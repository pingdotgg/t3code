import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { describeHostRequest } from "@t3tools/client-runtime/relay";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { RelayHostRequest } from "@t3tools/contracts/relay";
import { T, useGT, useMessages } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { AppState, Pressable, Text, View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import * as Dialog from "../../components/ui/Dialog";
import { useNowMinuteMs } from "../../lib/clock";
import { copyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { relativeTime } from "../../lib/time";
import { relayEnvironmentDiscovery } from "../../state/relay";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  decideManagedRelayHostRequestCommand,
  refreshManagedRelayEnvironments,
  refreshManagedRelayHostRequests,
  useManagedRelayHostRequests,
} from "./managedRelayState";

const VISIBLE_POLL_INTERVAL_MS = 10_000;

type Decision = "approve" | "reject";

function observedLabel(request: RelayHostRequest): string | null {
  const observed = request.observed;
  if (!observed) return null;
  const place = [observed.city, observed.country].filter(Boolean).join(", ");
  return [place, observed.asOrganization].filter(Boolean).join(" · ") || null;
}

/** Machines asking to join this account, with the words to compare and Add/Reject. */
export function HostRequestsSection() {
  const gt = useGT();
  const m = useMessages();
  const now = useNowMinuteMs();
  const requests = useManagedRelayHostRequests();
  const decide = useAtomCommand(decideManagedRelayHostRequestCommand, { reportFailure: false });
  const refreshRelayEnvironments = useAtomCommand(relayEnvironmentDiscovery.refreshAfterMutation, {
    reportFailure: false,
  });
  const [pending, setPending] = useState<string | null>(null);
  const pendingRef = useRef(false);
  const refreshedLinkedIdsRef = useRef<{
    readonly accountId: string | null;
    readonly ids: Set<string>;
  }>({ accountId: null, ids: new Set() });

  const open = (requests.data ?? []).filter(
    (request) => request.status === "pending" || request.status === "approved",
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls host requests while this account screen is active and refreshes on AppState resume
  useEffect(() => {
    if (!requests.accountId) return;
    const refresh = () => {
      refreshManagedRelayHostRequests();
    };
    const subscription = AppState.addEventListener("change", (next) => {
      if (next === "active") refresh();
    });
    const interval = setInterval(() => {
      if (AppState.currentState === "active") refresh();
    }, VISIBLE_POLL_INTERVAL_MS);
    return () => {
      subscription.remove();
      clearInterval(interval);
    };
  }, [requests.accountId]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refreshes external environment queries once per newly observed linked request (including first-seen linked)
  useEffect(() => {
    if (!requests.accountId || !requests.data) {
      if (refreshedLinkedIdsRef.current.accountId !== requests.accountId) {
        refreshedLinkedIdsRef.current = { accountId: requests.accountId, ids: new Set() };
      }
      return;
    }
    if (refreshedLinkedIdsRef.current.accountId !== requests.accountId) {
      refreshedLinkedIdsRef.current = { accountId: requests.accountId, ids: new Set() };
    }
    const seen = refreshedLinkedIdsRef.current.ids;
    let sawNewLinked = false;
    for (const request of requests.data) {
      if (request.status === "linked" && !seen.has(request.requestId)) {
        seen.add(request.requestId);
        sawNewLinked = true;
      }
    }
    if (sawNewLinked) {
      refreshManagedRelayEnvironments();
      void refreshRelayEnvironments();
    }
  }, [requests.accountId, requests.data, refreshRelayEnvironments]);

  if (open.length === 0 && !requests.error) return null;

  const run = async (request: RelayHostRequest, decision: Decision) => {
    const accountId = requests.accountId;
    if (!accountId || pendingRef.current) return;
    pendingRef.current = true;
    setPending(request.requestId);
    const result = await decide({
      accountId,
      requestId: request.requestId,
      decision,
      hostKeyThumbprint: request.hostKeyThumbprint,
    });
    pendingRef.current = false;
    setPending(null);
    if (result._tag === "Success") {
      if (decision === "approve") void refreshRelayEnvironments();
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    const cause = squashAtomCommandFailure(result);
    Dialog.alert(
      decision === "approve" ? gt`Could not add machine` : gt`Could not reject machine`,
      cause instanceof Error
        ? (errorDisplayMessage(cause, m) ?? cause.message)
        : gt`Try again in a moment.`,
    );
  };

  const confirmApprove = (request: RelayHostRequest, words: string) =>
    Dialog.confirm({
      title: gt`Add ${{ name: request.reported.hostName }}?`,
      message: gt`Add it only if the machine shows these words: ${{ words }}. Anyone signed in to this account can then control it as the user who ran setup.`,
      confirmText: gt`Add machine`,
      onConfirm: () => void run(request, "approve"),
    });

  return (
    <>
      <Text className="min-h-4 border-b border-clerk-border px-6 pt-8 pb-4 text-xs font-medium tracking-[0.3px] text-clerk-foreground-muted uppercase">
        {gt`Machines waiting to join`}
      </Text>
      {requests.error ? (
        <>
          <View collapsable={false} className="gap-0.5 border-b border-clerk-border px-6 py-4">
            <Text className="min-h-[22px] text-base text-clerk-foreground" numberOfLines={1}>
              {gt`Could not load pending machines`}
            </Text>
            <Text className="min-h-5 text-sm text-clerk-foreground-muted" numberOfLines={2}>
              {requests.error}
            </Text>
          </View>
          <Pressable
            accessibilityRole="button"
            onPress={requests.refresh}
            className="border-b border-clerk-border px-6 py-4 active:opacity-60"
          >
            <Text className="text-base font-semibold text-clerk-foreground">{gt`Retry`}</Text>
          </Pressable>
          {requests.errorTraceId ? (
            <Pressable
              accessibilityRole="button"
              onPress={() => {
                if (requests.errorTraceId) {
                  copyTextWithHaptic(requests.errorTraceId, { target: "connection-trace-id" });
                }
              }}
              className="border-b border-clerk-border px-6 py-4 active:opacity-60"
            >
              <Text className="text-base font-semibold text-clerk-foreground">
                {gt`Copy trace ID`}
              </Text>
            </Pressable>
          ) : null}
        </>
      ) : null}
      {open.map((request) => {
        const { words, keyMatches } = describeHostRequest(request);
        const wordText = words.join(" ");
        const observed = observedLabel(request);
        const busy = pending !== null;
        return (
          <View
            key={request.requestId}
            collapsable={false}
            className="gap-1 border-b border-clerk-border px-6 py-4"
          >
            <Text className="text-base text-clerk-foreground" numberOfLines={1}>
              {request.reported.hostName}
            </Text>
            <Text className="text-sm text-clerk-foreground-muted">
              {gt`Reported by the machine: ${{ platform: request.reported.platform }} ${{ arch: request.reported.arch }} · ${{ product: "T3 Code" }} ${{ version: request.reported.version }}`}
            </Text>
            {observed ? (
              <Text className="text-sm text-clerk-foreground-muted">
                {gt`Seen by ${{ product: "T3 Connect" }}: ${{ observed }}`}
              </Text>
            ) : null}
            <Text className="text-sm text-clerk-foreground-muted">
              {gt`Requested ${{ requested: relativeTime(request.createdAt, now, m) }} · last contact ${{ seen: relativeTime(request.lastSeenAt, now, m) }}`}
            </Text>
            {keyMatches ? (
              <Text
                accessibilityLabel={gt`Verification words`}
                className="pt-1 font-mono text-base text-clerk-foreground"
              >
                {wordText}
              </Text>
            ) : (
              <Text className="pt-1 text-sm text-red-500">
                <T>This request's key does not match its fingerprint. Reject it.</T>
              </Text>
            )}
            <View className="flex-row items-center justify-end gap-4 pt-2">
              {pending === request.requestId ? (
                <AppActivityIndicator
                  colorClassName={"accent-clerk-foreground-muted"}
                  size="small"
                />
              ) : request.status === "approved" ? (
                <>
                  <Text className="text-sm text-clerk-foreground-muted">
                    <T>Waiting for the machine to connect</T>
                  </Text>
                  <Pressable
                    accessibilityRole="button"
                    disabled={busy}
                    onPress={() => void run(request, "reject")}
                    className="active:opacity-60 disabled:opacity-50"
                  >
                    <Text className="text-base text-clerk-foreground">{gt`Undo`}</Text>
                  </Pressable>
                </>
              ) : (
                <>
                  <Pressable
                    accessibilityRole="button"
                    disabled={busy}
                    onPress={() => void run(request, "reject")}
                    className="active:opacity-60 disabled:opacity-50"
                  >
                    <Text className="text-base text-clerk-foreground-muted">{gt`Reject`}</Text>
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    disabled={busy || !keyMatches}
                    onPress={() => confirmApprove(request, wordText)}
                    className="active:opacity-60 disabled:opacity-50"
                  >
                    <Text className="text-base font-semibold text-clerk-foreground">
                      {gt`Add machine`}
                    </Text>
                  </Pressable>
                </>
              )}
            </View>
          </View>
        );
      })}
    </>
  );
}
