import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { BoardCard, EnvironmentId } from "@t3tools/contracts";
import { StackActions, useNavigation } from "@react-navigation/native";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { useGT } from "gt-react-native";
import { Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { EmptyState } from "../../components/ui/EmptyState";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { useNowMinuteMs } from "../../lib/clock";
import { cn } from "../../lib/cn";
import { useEnvironments } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { boardMobileSections } from "./boardSections";

function SectionTitle(props: { readonly children: string }) {
  return (
    <Text className="px-5 pb-1 pt-5 font-t3-medium text-xs text-foreground-muted">
      {props.children}
    </Text>
  );
}

/** A card row; it opens the card's newest thread when there is one. */
function CardRow(props: {
  readonly card: BoardCard;
  readonly detail?: string | null;
  readonly onOpen: (() => void) | null;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      disabled={props.onOpen === null}
      onPress={props.onOpen ?? undefined}
      className="gap-0.5 border-b border-border-subtle px-5 py-3 active:bg-subtle"
    >
      <Text className="font-t3-medium text-base text-foreground" numberOfLines={1}>
        {props.card.title}
      </Text>
      {props.detail ? (
        <Text className="text-xs text-foreground-muted" numberOfLines={2}>
          {props.detail}
        </Text>
      ) : null}
    </Pressable>
  );
}

function EnvironmentBoard(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string | null;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const mutate = useAtomCommand(serverEnvironment.mutateBoard, "board");
  const now = useNowMinuteMs();
  const result = useAtomValue(
    serverEnvironment.boardLive({ environmentId: props.environmentId, input: {} }),
  );
  const list = Option.getOrNull(AsyncResult.value(result));
  if (list === null) return null;
  const sections = boardMobileSections(list.cards, now);
  const byId = new Map(list.cards.map((card) => [card.id, card]));
  const openThread = (card: BoardCard) => {
    const threadId = card.threadIds.at(-1);
    return threadId === undefined
      ? null
      : () =>
          navigation.dispatch(
            StackActions.push("Thread", scopeThreadRef(props.environmentId, threadId)),
          );
  };
  const parentTitle = (card: BoardCard) =>
    card.parentCardId === null ? null : (byId.get(card.parentCardId)?.title ?? null);
  const empty =
    sections.drafts.length === 0 &&
    sections.waiting.length === 0 &&
    sections.requirements.length === 0 &&
    sections.finished.length === 0;
  return (
    <View>
      {props.label === null ? null : (
        <Text className="px-5 pt-4 font-t3-bold text-sm text-foreground">{props.label}</Text>
      )}
      {empty ? (
        <Text className="px-5 py-3 text-sm text-foreground-muted">
          {gt("Nothing on the board needs you.")}
        </Text>
      ) : null}
      {sections.drafts.length > 0 ? (
        <>
          <SectionTitle>{gt("Plans waiting for you")}</SectionTitle>
          {sections.drafts.map((draft) => (
            <View
              key={draft.requirement.id}
              className="gap-2 border-b border-border-subtle px-5 py-3"
            >
              <Text className="font-t3-medium text-base text-foreground">
                {draft.isNew
                  ? draft.requirement.title
                  : gt("Split “{title}”", { title: draft.requirement.title })}
              </Text>
              {draft.tasks.map((task, index) => (
                <Text key={task.id} className="text-sm text-foreground-secondary">
                  {`${index + 1}. ${task.title}`}
                </Text>
              ))}
              <View className="flex-row gap-2">
                <Button
                  size="compact"
                  label={gt("Put it on the board")}
                  onPress={() =>
                    void mutate({
                      environmentId: props.environmentId,
                      input: { type: "plan.confirm", cardId: draft.requirement.id },
                    })
                  }
                />
                <Button
                  size="compact"
                  tone="secondary"
                  label={gt("Not this")}
                  onPress={() =>
                    void mutate({
                      environmentId: props.environmentId,
                      input: { type: "plan.reject", cardId: draft.requirement.id },
                    })
                  }
                />
              </View>
            </View>
          ))}
        </>
      ) : null}
      {sections.waiting.length > 0 ? (
        <>
          <SectionTitle>{gt("Waiting on you")}</SectionTitle>
          {sections.waiting.map((card) => (
            <CardRow
              key={card.id}
              card={card}
              detail={
                card.column === "review"
                  ? gt("Check what the agent did")
                  : (parentTitle(card) ?? gt("Your task"))
              }
              onOpen={openThread(card)}
            />
          ))}
        </>
      ) : null}
      {sections.requirements.length > 0 ? (
        <>
          <SectionTitle>{gt("Requirements")}</SectionTitle>
          {sections.requirements.map(({ requirement, done, total }) => (
            <View key={requirement.id} className="gap-1.5 border-b border-border-subtle px-5 py-3">
              <View className="flex-row items-center gap-2">
                <Text
                  className="min-w-0 flex-1 font-t3-medium text-base text-foreground"
                  numberOfLines={1}
                >
                  {requirement.title}
                </Text>
                <Text className="text-xs text-foreground-muted">{`${done}/${total}`}</Text>
              </View>
              <View className="h-1.5 overflow-hidden rounded-full bg-subtle-strong">
                <View
                  className={cn("h-full rounded-full bg-primary")}
                  style={{ width: `${total === 0 ? 0 : Math.round((done / total) * 100)}%` }}
                />
              </View>
              {requirement.dueDate === null ? null : (
                <Text className="text-xs text-foreground-muted">
                  {gt("Due {date}", { date: requirement.dueDate })}
                </Text>
              )}
            </View>
          ))}
        </>
      ) : null}
      {sections.finished.length > 0 ? (
        <>
          <SectionTitle>{gt("Finished this week")}</SectionTitle>
          {sections.finished.map((card) => (
            <CardRow
              key={card.id}
              card={card}
              detail={card.summaryHeadline ?? parentTitle(card)}
              onOpen={openThread(card)}
            />
          ))}
        </>
      ) : null}
    </View>
  );
}

/** The board on the phone: what needs the user, and how the work is coming along. */
export function BoardScreen() {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const { environments, isReady } = useEnvironments();
  if (isReady && environments.length === 0) {
    return (
      <EmptyState
        variant="plain"
        title={gt("No environment connected")}
        detail={gt("Connect an environment to see its board.")}
      />
    );
  }
  return (
    <ScreenScrollView
      contentInsetAdjustmentBehavior="automatic"
      contentContainerStyle={{ paddingBottom: insets.bottom + 96 }}
    >
      {environments.map((environment) => (
        <EnvironmentBoard
          key={environment.environmentId}
          environmentId={environment.environmentId}
          label={environments.length > 1 ? environment.label : null}
        />
      ))}
    </ScreenScrollView>
  );
}
