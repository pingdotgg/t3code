import { useAtomValue } from "@effect/atom-react";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  EnvironmentAuthorizationError,
  JarvisError,
  type EnvironmentId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom } from "effect/reactivity";
import { useGT, useLocale } from "gt-react-native";
import { useEffect, useEffectEvent, useRef, useState, type ReactNode } from "react";
import { View } from "react-native";

import { AppText } from "../../components/ui/AppText";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRow } from "../../components/ui/ListRow";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import { formatJarvisDay, jarvisEntryView, jarvisWaitingCount } from "./jarvisEntry.logic";
import {
  jarvisPrimaryEnvironmentIdAtom,
  jarvisThreadCardsAtomFamily,
  jarvisTodayAtomFamily,
  startJarvisToday,
} from "./jarvisState";

const NO_START_PERMISSION = Atom.make(false);
const isJarvisError = Schema.is(JarvisError);
const isAuthorizationError = Schema.is(EnvironmentAuthorizationError);

type StartAttempt = { readonly environmentId: EnvironmentId } & (
  | { readonly kind: "pending" | "unconfirmed" }
  | { readonly kind: "confirmed"; readonly threadId: ThreadId }
  | { readonly kind: "rejected"; readonly message: string }
);

function JarvisHomeEntry({
  children,
  message,
}: {
  readonly children: ReactNode;
  readonly message: string | null;
}) {
  return (
    <View className="mx-2 my-1 overflow-hidden rounded-xl bg-grouped-card">
      {children}
      {message === null ? null : (
        <AppText
          accessibilityLiveRegion="polite"
          className="px-4 pb-3 text-sm text-danger-foreground"
        >
          {message}
        </AppText>
      )}
    </View>
  );
}

function JarvisOpenRow(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly day: string;
  readonly onPress: () => void;
}) {
  const gt = useGT();
  const locale = useLocale();
  const count = useAtomValue(
    jarvisThreadCardsAtomFamily({
      environmentId: props.environmentId,
      input: { threadId: props.threadId },
    }),
    (result) => jarvisWaitingCount(AsyncResult.getOrElse(result, () => null)?.cards ?? []),
  );
  return (
    <ListRow
      label={gt("Jarvis · {day}", { day: formatJarvisDay(props.day, locale) })}
      {...(count === 0 ? {} : { detail: gt("{count} waiting", { count }) })}
      onPress={props.onPress}
    />
  );
}

export function useJarvisHomeEntry(visible: boolean) {
  const gt = useGT();
  const selectDetail = useSelectWorkspaceDetail();
  const environmentId = useAtomValue(jarvisPrimaryEnvironmentIdAtom);
  const today = useEnvironmentQuery(
    environmentId === null ? null : jarvisTodayAtomFamily({ environmentId, input: {} }),
  );
  const view = jarvisEntryView(today.data, today.error);
  const threadId = view.kind === "open" ? view.threadId : null;
  const canStart = useAtomValue(
    environmentId === null ? NO_START_PERMISSION : startJarvisToday.permissionAtom(environmentId),
  );
  const start = useAtomCommand(startJarvisToday, { reportFailure: false });
  const [attempt, setAttempt] = useState<StartAttempt | null>(null);
  const pending = useRef(new Set<EnvironmentId>());
  if (attempt !== null && attempt.environmentId !== environmentId) setAttempt(null);
  const activeAttempt = attempt?.environmentId === environmentId ? attempt : null;
  const openedThreadId =
    activeAttempt?.kind === "confirmed"
      ? activeAttempt.threadId
      : activeAttempt?.kind === "unconfirmed"
        ? threadId
        : null;

  const [navigation, setNavigation] = useState<{
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
  } | null>(null);
  if (visible && environmentId !== null && openedThreadId !== null) {
    setNavigation({ environmentId, threadId: openedThreadId });
    setAttempt(null);
  }
  const openThread = useEffectEvent((target: NonNullable<typeof navigation>) => {
    selectDetail({ name: "Thread", params: target });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opens the native route once per resolved start
  useEffect(() => {
    if (navigation !== null) openThread(navigation);
  }, [navigation]);

  if (environmentId === null || view.kind === "hidden") return null;

  const openToday = async () => {
    if (!canStart || pending.current.has(environmentId)) return;
    pending.current.add(environmentId);
    const started = { kind: "pending", environmentId } as const;
    setAttempt(started);
    const result = await start({ environmentId, input: {} });
    pending.current.delete(environmentId);
    if (result._tag === "Success") {
      setAttempt((current) =>
        current === started
          ? { kind: "confirmed", environmentId, threadId: result.value.threadId }
          : current,
      );
      return;
    }
    const error = squashAtomCommandFailure(result);
    setAttempt((current) => {
      if (current !== started) return current;
      return isJarvisError(error) || isAuthorizationError(error)
        ? { kind: "rejected", environmentId, message: error.message }
        : { kind: "unconfirmed", environmentId };
    });
  };

  const message =
    activeAttempt?.kind === "rejected"
      ? activeAttempt.message
      : activeAttempt?.kind === "unconfirmed" && threadId === null
        ? gt("I couldn't confirm that today's thread opened.")
        : null;

  let row: ReactNode;
  switch (view.kind) {
    case "open":
      row = (
        <JarvisOpenRow
          environmentId={environmentId}
          threadId={view.threadId}
          day={view.day}
          onPress={() => {
            setAttempt(null);
            selectDetail({ name: "Thread", params: { environmentId, threadId: view.threadId } });
          }}
        />
      );
      break;
    case "can-start":
      row = (
        <ListActionRow
          label={gt("Open today's thread")}
          {...(view.detail === null ? {} : { description: view.detail })}
          disabled={!canStart || activeAttempt?.kind === "confirmed"}
          loading={activeAttempt?.kind === "pending"}
          onPress={() => void openToday()}
        />
      );
      break;
    case "unavailable":
      row = (
        <AppText className="px-4 py-3 text-sm text-foreground-muted">
          {view.detail ??
            (today.data?.status.availability === "needs-update"
              ? gt("Jarvis needs updating before RuCode can use it.")
              : gt("Jarvis isn't installed where this environment expects it."))}
        </AppText>
      );
      break;
    case "failed":
      row = (
        <ListActionRow
          label={gt("Retry", { $context: "verb, button" })}
          description={gt("I can't reach this environment right now.")}
          onPress={today.refresh}
        />
      );
      break;
  }
  return <JarvisHomeEntry message={message}>{row}</JarvisHomeEntry>;
}
