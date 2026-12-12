import type { CommandOutputView } from "@t3tools/client-runtime/state/command-output";
import type { EnvironmentId, ThreadId, TurnItemId } from "@t3tools/contracts";
import type { TerminalSpan } from "@t3tools/shared/terminalOutput";
import { T, Var } from "gt-react";
import { memo, useLayoutEffect, useRef } from "react";

import { useTheme } from "../../hooks/useTheme";
import { useServerConfigs } from "../../state/entities";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentQuery } from "../../state/query";
import { resolveOutputLines, splitTerminalLines } from "./commandOutputLines";
import type { TurnItemSource } from "./timelineRowContext";

const FOLLOW_SLACK_PX = 8;

const CommandOutputLine = memo(function CommandOutputLine(props: {
  readonly plainText: string | null;
  readonly spans: ReadonlyArray<TerminalSpan> | null;
  readonly newlineAfter: boolean;
}) {
  if (props.spans === null) {
    const text = props.plainText ?? "";
    if (text.length === 0) return props.newlineAfter ? "\n" : null;
    return props.newlineAfter ? `${text}\n` : text;
  }
  if (props.spans.length === 0) return props.newlineAfter ? "\n" : null;
  if (props.spans.length === 1 && props.spans[0]!.style === null) {
    return props.newlineAfter ? `${props.spans[0]!.text}\n` : props.spans[0]!.text;
  }
  return (
    <>
      {props.spans.map((span, index) =>
        span.style === null ? (
          span.text
        ) : (
          // Spans within a cached immutable line never reorder.
          // oxlint-disable-next-line react/no-array-index-key
          <span key={index} style={span.style}>
            {span.text}
          </span>
        ),
      )}
      {props.newlineAfter ? "\n" : null}
    </>
  );
});

export function useCommandOutputStreaming(environmentId: EnvironmentId): boolean {
  return (
    useServerConfigs().get(environmentId)?.environment.capabilities.commandOutputStreaming === true
  );
}

/**
 * Output of one expanded command row: streams while the command runs, then
 * shows its final output. Mount it only when `useCommandOutputStreaming` holds
 * or a `source` serves the output.
 * It subscribes only while mounted, so collapsed rows and other threads receive nothing.
 */
export function CommandOutputPanel(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly itemId: TurnItemId;
  readonly source?: TurnItemSource["commandOutput"] | undefined;
}) {
  const input = { threadId: props.threadId, itemId: props.itemId };
  const { data, error } = useEnvironmentQuery<CommandOutputView, unknown>(
    props.source
      ? props.source(input)
      : orchestrationEnvironment.v2.commandOutput({ environmentId: props.environmentId, input }),
  );
  const scrollRef = useRef<HTMLDivElement>(null);
  const followRef = useRef(true);
  const text = data?.output.text ?? "";
  const { resolvedTheme } = useTheme();

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pins the output scroller's scrollTop to the bottom after each commit while the user follows
  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (element && followRef.current) element.scrollTop = element.scrollHeight;
  });

  if (text.length === 0) {
    if (error) {
      return (
        <div className="text-destructive">
          <T>
            Couldn&apos;t load output: <Var>{error}</Var>
          </T>
        </div>
      );
    }
    if (data === null) {
      return (
        <div className="text-muted-foreground italic">
          <T>Loading output…</T>
        </div>
      );
    }
    return data.running ? null : (
      <div className="text-muted-foreground italic">
        <T>No output.</T>
      </div>
    );
  }
  // Parse after all hooks to preserve the text/theme compiler cache.
  const lines = resolveOutputLines(splitTerminalLines(text), resolvedTheme);
  return (
    <div
      ref={scrollRef}
      onScroll={(event) => {
        const element = event.currentTarget;
        followRef.current =
          element.scrollHeight - element.scrollTop - element.clientHeight <= FOLLOW_SLACK_PX;
      }}
      className="max-h-80 overflow-auto text-muted-foreground"
    >
      {data?.output.truncated ? (
        <div className="italic">
          <T>Earlier output not shown</T>
        </div>
      ) : null}
      {lines.map((line) => (
        <CommandOutputLine
          key={line.id}
          plainText={line.plainText}
          spans={line.spans}
          newlineAfter={line.newlineAfter}
        />
      ))}
    </div>
  );
}
