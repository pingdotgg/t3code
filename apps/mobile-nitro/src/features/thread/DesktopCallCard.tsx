import {
  type DesktopCallLine,
  desktopToolOf,
  parseDesktopCall,
} from "@t3tools/client-runtime/work-log/desktop-call";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import { msg } from "gt-i18n";
import { useMemo } from "react";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { Icon } from "../../ui/Icon.tsx";
import { useTheme } from "../../ui/theme.ts";

const formatSeconds = (seconds: number) => `${seconds.toFixed(1)} s`;

const CARD = {
  marginLeft: 16,
  marginRight: 16,
  marginTop: 4,
  marginBottom: 4,
  borderWidth: 1,
} as const;
const HEADER = {
  flexDirection: "row",
  alignItems: "center",
  gap: 8,
  paddingLeft: 12,
  paddingRight: 12,
  paddingTop: 10,
  paddingBottom: 10,
} as const;
const STEP = {
  flexDirection: "row",
  alignItems: "flex-start",
  gap: 8,
  paddingLeft: 12,
  paddingRight: 12,
  paddingTop: 5,
  paddingBottom: 5,
} as const;

/** A `desktop_observe` or `desktop_act` call: what the agent saw or did on the user's Mac. */
export function DesktopCallCard(props: {
  readonly item: Extract<OrchestrationV2TurnItem, { type: "dynamic_tool" }>;
}) {
  const { item } = props;
  const theme = useTheme();
  const m = useMessages();
  const tool = desktopToolOf(item.toolName);
  const call = useMemo(
    () => (tool === null ? null : parseDesktopCall(tool, item.input, item.output)),
    [tool, item.input, item.output],
  );
  if (call === null) return null;
  const running = item.status === "running";
  const display = call.display + 1;
  const total = call.lines.reduce((sum, line) => sum + (line.seconds ?? 0), 0);
  const failedCount = call.lines.filter((line) => line.status === "failed").length;
  const title =
    call.tool === "observe"
      ? running
        ? m(msg("Looking at your screen"))
        : m(msg("Looked at your screen"))
      : running
        ? m(msg("Using your screen"))
        : m(msg("Acted on your screen"));
  const meta = (
    call.tool === "observe"
      ? [
          m(msg`Display ${{ display }}`),
          call.observed?.frontApp ?? null,
          call.observed && call.observed.marks > 0
            ? call.observed.marks === 1
              ? m(msg("1 mark on screen"))
              : m(msg`${{ count: call.observed.marks }} marks on screen`)
            : null,
        ]
      : [
          m(msg`Display ${{ display }}`),
          call.lines.length === 1
            ? m(msg("1 command"))
            : m(msg`${{ count: call.lines.length }} commands`),
          failedCount > 0 ? m(msg`${{ count: failedCount }} failed`) : null,
          total > 0 ? formatSeconds(total) : null,
        ]
  )
    .filter((part) => part !== null)
    .join(" · ");

  return (
    <View layout={CARD} style={{ borderColor: theme.border, cornerRadius: 12 }}>
      <View layout={HEADER}>
        <Icon
          name={call.tool === "observe" ? "display" : "cursorarrow.click"}
          size={13}
          color={theme.secondary}
        />
        <View layout={{ flex: 1, gap: 2 }}>
          <Text fontSize={14} fontWeight="medium" color={theme.foreground} numberOfLines={1}>
            {title}
          </Text>
          <Text fontSize={12} color={theme.secondary} numberOfLines={1}>
            {meta}
          </Text>
        </View>
      </View>
      {call.stopped !== null ? (
        <Divided color={theme.border}>
          <View layout={STEP}>
            <Icon name="stop.circle" size={12} color={theme.secondary} />
            <Text fontSize={12} color={theme.secondary} layout={{ flex: 1 }}>
              {call.stopped}
            </Text>
          </View>
        </Divided>
      ) : null}
      {call.error !== null ? (
        <Divided color={theme.border}>
          <Text fontSize={12} color={theme.danger} layout={{ margin: 12 }}>
            {call.error}
          </Text>
        </Divided>
      ) : null}
      {call.lines.length > 0 ? (
        <Divided color={theme.border}>
          <View layout={{ paddingTop: 4, paddingBottom: 6 }}>
            {call.lines.map((line, index) => (
              // oxlint-disable-next-line react/no-array-index-key -- a batch's lines repeat and never reorder.
              <Step key={index} line={line} running={running} />
            ))}
          </View>
        </Divided>
      ) : null}
    </View>
  );
}

function Divided(props: { readonly color: string; readonly children: React.ReactNode }) {
  return (
    <View>
      <View layout={{ height: 1 }} style={{ background: props.color }} />
      {props.children}
    </View>
  );
}

function Step(props: { readonly line: DesktopCallLine; readonly running: boolean }) {
  const { line } = props;
  const theme = useTheme();
  const m = useMessages();
  const note =
    line.status === "failed"
      ? (line.detail ?? m(msg("Failed")))
      : line.status === "skipped"
        ? m(msg("Skipped"))
        : line.found !== null
          ? m(msg`Found at (${{ x: line.found.x }}, ${{ y: line.found.y }})`)
          : line.detail;
  const icon =
    line.status === "done"
      ? { name: "checkmark", color: theme.online }
      : line.status === "failed"
        ? { name: "xmark", color: theme.danger }
        : line.status === "pending" && props.running
          ? { name: "ellipsis", color: theme.secondary }
          : { name: "minus", color: theme.secondary };
  return (
    <View layout={STEP}>
      <View layout={{ width: 14, alignItems: "center", paddingTop: 2 }}>
        <Icon name={icon.name} size={11} color={icon.color} />
      </View>
      <View layout={{ flex: 1, gap: 2 }}>
        <Text
          fontSize={13}
          color={line.status === "skipped" ? theme.secondary : theme.foreground}
          numberOfLines={2}
        >
          {line.line}
        </Text>
        {note ? (
          <Text
            fontSize={12}
            color={line.status === "failed" ? theme.danger : theme.secondary}
            numberOfLines={3}
          >
            {note}
          </Text>
        ) : null}
      </View>
      {line.seconds !== null ? (
        <Text fontSize={12} color={theme.secondary}>
          {formatSeconds(line.seconds)}
        </Text>
      ) : null}
    </View>
  );
}
