import { AuthOrchestrationOperateScope, type ScopedThreadRef } from "@t3tools/contracts";
import {
  forkInboxLabel,
  resolveQuestionCursor,
  type QuestionCursor,
  type ThreadPendingUserInput,
} from "@t3tools/client-runtime/state/thread-requests";
import { msg } from "gt-i18n";
import { useState } from "react";
import { Text, View } from "nitro-ui-renderer";
import { useMessages } from "../../i18n/messages.ts";
import { useEnvironmentScope } from "../../state/server.ts";
import { GlassSurface } from "../../ui/GlassSurface.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { useTheme } from "../../ui/theme.ts";
import { setQuestionSnooze, useSleepingQuestions } from "./ForkQuestionSnooze.tsx";

export function useForkQuestionReview(choices: readonly ThreadPendingUserInput[], inline = false) {
  const sleeping = useSleepingQuestions(choices);
  const awake = choices.filter((q) => !sleeping.has(q.requestId));
  const [cursor, setCursor] = useState<QuestionCursor>({ id: null, index: 0, reviewing: false });
  const current = resolveQuestionCursor(awake, cursor);
  if (current !== cursor) setCursor(current);
  const preview = awake[current.index];
  const open = (index: number, reviewing = true) => {
    const target = awake[index];
    if (target) setCursor({ id: target.requestId, index, reviewing });
  };
  return {
    awake,
    sleeping: choices.filter((q) => sleeping.has(q.requestId)),
    preview,
    index: current.index,
    request: inline || current.reviewing ? preview : null,
    close: inline ? undefined : () => setCursor({ ...current, reviewing: false }),
    open,
  };
}
export type ForkReview = ReturnType<typeof useForkQuestionReview>;

const target = { width: 44, height: 44, justifyContent: "center", alignItems: "center" } as const;
function Step({ back, onPress }: { readonly back: boolean; readonly onPress: () => void }) {
  const theme = useTheme();
  const m = useMessages();
  return (
    <View layout={target}>
      <Icon name={back ? "chevron.left" : "chevron.right"} size={15} color={theme.icon} />
      <MenuOverlay
        items={[]}
        accessibilityTitle={back ? m(msg("Previous question")) : m(msg("Next question"))}
        onSelect={() => {}}
        onPress={onPress}
      />
    </View>
  );
}

export function ForkInboxBar({
  threadRef,
  review,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly review: ForkReview;
}) {
  const m = useMessages();
  const theme = useTheme();
  const canOperate = useEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope);
  const { awake, sleeping, preview, index, open, close, request } = review;
  const count = awake.length;
  if (!preview && !sleeping.length) return null;
  const menu = sleeping.map((q) => ({
    id: q.requestId,
    title: m(msg("Wake now")) + " · " + (forkInboxLabel(q) || q.questions[0]?.question || ""),
    on: false,
    group: "",
    systemImage: "clock",
    disabled: !canOperate,
  }));
  const wake = (id: string) => {
    const question = sleeping.find((q) => q.requestId === id);
    if (question && canOperate) void setQuestionSnooze(threadRef, question, null);
  };
  const wakeMenu = (
    <View
      layout={{
        height: 44,
        minWidth: 44,
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "center",
        gap: 5,
        paddingHorizontal: 8,
      }}
    >
      <Icon name="clock" size={15} color={theme.icon} />
      <Text fontSize={13} color={theme.muted}>
        {String(menu.length)}
      </Text>
      <MenuOverlay accessibilityTitle={m(msg("Wake now"))} items={menu} onSelect={wake} />
    </View>
  );
  if (!preview)
    return (
      <GlassSurface cornerRadius={22} layout={{ alignSelf: "center" }}>
        {wakeMenu}
      </GlassSurface>
    );
  const title = forkInboxLabel(preview) || preview.questions[0]?.question || "";
  return (
    <GlassSurface
      cornerRadius={22}
      layout={{ height: 44, flexDirection: "row", alignItems: "center", paddingHorizontal: 4 }}
    >
      {count > 1 && <Step back onPress={() => open((index + count - 1) % count, !!request)} />}
      <View
        layout={{
          flex: 1,
          height: 44,
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          paddingHorizontal: count > 1 ? 0 : 10,
        }}
      >
        {count > 1 ? (
          <Text fontSize={13} color={theme.muted}>
            {index + 1 + " / " + count}
          </Text>
        ) : (
          <Icon name="questionmark.bubble" size={15} color={theme.icon} />
        )}
        <Text
          fontSize={14}
          fontWeight="medium"
          numberOfLines={1}
          color={theme.foreground}
          layout={{ flex: 1 }}
        >
          {title}
        </Text>
        <Icon name={request ? "chevron.down" : "chevron.up"} size={11} color={theme.iconMuted} />
        <MenuOverlay
          accessibilityTitle={preview.questions[0]?.question ?? title}
          items={awake.map((q) => ({
            id: q.requestId,
            title: q.questions[0]?.question ?? "",
            group: "",
            on: q === preview,
          }))}
          onSelect={(id) => open(awake.findIndex((q) => q.requestId === id))}
          {...(!request ? { onPress: () => open(index) } : {})}
        />
      </View>
      {count > 1 && <Step back={false} onPress={() => open((index + 1) % count, !!request)} />}
      {menu.length > 0 && wakeMenu}
      {request && close && (
        <View layout={{ height: 44, paddingHorizontal: 10, justifyContent: "center" }}>
          <Text fontSize={14} fontWeight="medium" color={theme.primaryText}>
            {m(msg("Chat"))}
          </Text>
          <MenuOverlay
            accessibilityTitle={m(msg("Back to chat"))}
            items={[]}
            onSelect={() => {}}
            onPress={close}
          />
        </View>
      )}
    </GlassSurface>
  );
}
