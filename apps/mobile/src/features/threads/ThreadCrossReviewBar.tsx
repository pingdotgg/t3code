import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { crossReviewStatus, latestCrossReviewLoop } from "@t3tools/client-runtime/cross-review";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { isCrossReviewLoopActive, type ScopedThreadRef } from "@t3tools/contracts";
import { msg, useGT, useLocale } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { m } from "../../i18n/messages";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";

function alertOnFailure(failureTitle: string, result: AtomCommandResult<unknown, unknown>) {
  if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
    const error = squashAtomCommandFailure(result);
    Dialog.alert(failureTitle, errorDisplayMessage(error, m) ?? m(msg("Try again.")));
  }
}

/**
 * A running cross-review above the composer, with the answers its pauses wait for. Starting one,
 * choosing findings and reading them happen on web and desktop.
 */
/** The thread's cross-review while it runs; null when none is running or the server has none. */
export function useActiveCrossReviewLoop(threadRef: ScopedThreadRef | null, available: boolean) {
  const loops = useEnvironmentQuery(
    threadRef !== null && available
      ? serverEnvironment.crossReviewLoops({
          environmentId: threadRef.environmentId,
          input: { threadId: threadRef.threadId },
        })
      : null,
  ).data;
  const loop = latestCrossReviewLoop(loops);
  return loop !== null && isCrossReviewLoopActive(loop) ? loop : null;
}

export function ThreadCrossReviewBar(props: {
  readonly threadRef: ScopedThreadRef | null;
  readonly available: boolean;
  readonly canOperateThread: boolean;
}) {
  const { threadRef } = props;
  const gt = useGT();
  const locale = useLocale();
  const loop = useActiveCrossReviewLoop(threadRef, props.available);
  const respond = useAtomCommand(serverEnvironment.respondToCrossReview, "answer cross-review");
  const stop = useAtomCommand(serverEnvironment.stopCrossReview, "stop cross-review");
  const [busy, setBusy] = useState(false);
  if (threadRef === null || loop === null) return null;

  const status = crossReviewStatus(loop, locale, m);
  const round = loop.rounds.at(-1)?.number ?? 1;
  const disabled = busy || !props.canOperateThread;
  const answer = (action: "send" | "next_round" | "finish") => {
    setBusy(true);
    void respond({
      environmentId: threadRef.environmentId,
      input: { loopId: loop.id, round, action },
    }).then((result) => {
      setBusy(false);
      alertOnFailure(gt`Could not update the cross-review`, result);
    });
  };
  const stopLoop = () => {
    setBusy(true);
    void stop({ environmentId: threadRef.environmentId, input: { loopId: loop.id } }).then(
      (result) => {
        setBusy(false);
        alertOnFailure(gt`Could not stop the cross-review`, result);
      },
    );
  };

  return (
    <View className="flex-row items-center gap-2 px-4 pb-2">
      <SymbolView name="magnifyingglass" size={12} tintColorClassName="accent-foreground-muted" />
      <View className="min-w-0 flex-1">
        <Text className="text-xs font-medium text-foreground" numberOfLines={1}>
          {status.title}
        </Text>
        {status.detail === null ? null : (
          <Text className="text-xs text-foreground-muted" numberOfLines={1}>
            {status.detail}
          </Text>
        )}
      </View>
      {!props.canOperateThread ? null : loop.phase === "awaiting_send" ? (
        <>
          <Button
            label={gt`Finish`}
            tone="text"
            disabled={disabled}
            onPress={() => answer("finish")}
          />
          <Button
            label={gt`Send all`}
            tone="text"
            disabled={disabled}
            onPress={() => answer("send")}
          />
        </>
      ) : loop.phase === "awaiting_next_round" ? (
        <>
          <Button
            label={gt`Finish`}
            tone="text"
            disabled={disabled}
            onPress={() => answer("finish")}
          />
          <Button
            label={gt`Review again`}
            tone="text"
            disabled={disabled}
            onPress={() => answer("next_round")}
          />
        </>
      ) : (
        <Button label={gt`Stop`} tone="text" disabled={disabled} onPress={stopLoop} />
      )}
    </View>
  );
}
