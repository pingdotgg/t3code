import { useAtomValue } from "@effect/atom-react";
import {
  commandProgressFailed,
  commandProgressMeta,
  commandProgressPercent,
  commandProgressRate,
  commandProgressSource,
  commandQuietHint,
  commandTimeLeft,
  hasCommandProgress,
} from "@t3tools/client-runtime/state/command-progress-display";
import type { EnvironmentId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { Text, View } from "nitro-ui-renderer";

import { useFormattingLocale, useMessages } from "../../i18n/messages.ts";
import { useSecondClock } from "../../lib/useSecondClock.ts";
import { orchestrationEnvironment } from "../../state/orchestration.ts";
import { useTheme } from "../../ui/theme.ts";

function TimeLeft(props: { readonly etaAt: number }) {
  const theme = useTheme();
  const text = commandTimeLeft(props.etaAt, useSecondClock(true), useMessages());
  return text ? (
    <Text fontSize={12} color={theme.muted}>
      {text}
    </Text>
  ) : null;
}

function QuietHint(props: { readonly lastOutputAt: number }) {
  const theme = useTheme();
  const text = commandQuietHint(props.lastOutputAt, useSecondClock(true), useMessages());
  return text ? (
    <Text fontSize={12} color={theme.warningForeground}>
      {text}
    </Text>
  ) : null;
}

/** apps/mobile's ThreadCommandProgress. It alone subscribes; unmounting ends the subscription. */
export function CommandProgress(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly itemId: TurnItemId;
  readonly mayStall: boolean;
}) {
  const theme = useTheme();
  const m = useMessages();
  const locale = useFormattingLocale();
  const view = AsyncResult.getOrElse(
    useAtomValue(
      orchestrationEnvironment.v2.commandProgress({
        environmentId: props.environmentId,
        input: { threadId: props.threadId, itemId: props.itemId, mode: "progress" },
      }),
    ),
    () => null,
  );
  const progress = view?.progress;
  const quiet =
    props.mayStall && view?.lastOutputAt !== undefined ? (
      <QuietHint lastOutputAt={view.lastOutputAt} />
    ) : null;
  if (!progress || !hasCommandProgress(progress)) return quiet;
  const meta = commandProgressMeta(progress, m, locale);
  const rate = commandProgressRate(progress, m, locale);
  const failed = commandProgressFailed(progress, m);
  const source = commandProgressSource(progress, m);
  const percent =
    progress.fraction === undefined ? undefined : commandProgressPercent(progress.fraction);
  return (
    <View layout={{ gap: 4 }}>
      {percent === undefined ? null : (
        <View
          layout={{ height: 4, flexDirection: "row", overflow: "hidden" }}
          style={{ background: theme.border, cornerRadius: 2 }}
        >
          <View
            layout={{ flexGrow: percent }}
            style={{ background: theme.primary, cornerRadius: 2 }}
          />
          <View layout={{ flexGrow: 100 - percent }} />
        </View>
      )}
      <View layout={{ flexDirection: "row", flexWrap: "wrap", columnGap: 8 }}>
        {meta ? (
          <Text fontSize={12} color={theme.muted} numberOfLines={1} layout={{ flexShrink: 1 }}>
            {meta}
          </Text>
        ) : null}
        {rate ? (
          <Text fontSize={12} color={theme.muted}>
            {rate}
          </Text>
        ) : null}
        {failed ? (
          <Text fontSize={12} color={theme.danger}>
            {failed}
          </Text>
        ) : null}
        {view.etaAt === undefined ? null : <TimeLeft etaAt={view.etaAt} />}
        {quiet}
        {source ? (
          <Text fontSize={12} color={theme.muted}>
            {source}
          </Text>
        ) : null}
      </View>
    </View>
  );
}
