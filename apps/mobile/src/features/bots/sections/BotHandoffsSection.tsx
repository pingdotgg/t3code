import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type {
  BotHandoff,
  BotHandoffId,
  BotWithLiveState,
  EnvironmentId,
  ThreadId,
} from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, TextInput, View } from "react-native";

import { AppActivityIndicator } from "../../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { Chip } from "../../../components/ui/Chip";
import { ErrorBanner } from "../../../components/ui/ErrorBanner";
import { ListSection } from "../../../components/ui/ListSection";
import { cn } from "../../../lib/cn";
import { botEnvironment, useEnvironmentBots } from "../../../state/bots";
import { useEnvironmentQuery } from "../../../state/query";
import { useAtomCommand } from "../../../state/use-atom-command";

export function BotHandoffsSection(props: {
  readonly environmentId: EnvironmentId;
  readonly bot: BotWithLiveState;
  readonly onOpenThread: (threadId: ThreadId) => void;
}) {
  const gt = useGT();
  const handoffsQuery = useEnvironmentQuery(
    botEnvironment.handoffsList({
      environmentId: props.environmentId,
      input: { botId: props.bot.id, limit: 50 },
    }),
  );
  const handoffs = handoffsQuery.data?.handoffs ?? [];

  const allBots = useEnvironmentBots(props.environmentId, { includeArchived: false });
  const peerBots = allBots.filter(
    (candidate) => candidate.id !== props.bot.id && candidate.archivedAt === null,
  );
  const botById = new Map(allBots.map((candidate) => [candidate.id, candidate] as const));

  const isArchived = props.bot.archivedAt !== null;
  const canCreate = useAtomValue(botEnvironment.handoffsCreate.permissionAtom(props.environmentId));
  const canCancel = useAtomValue(botEnvironment.handoffsCancel.permissionAtom(props.environmentId));
  const canEnsureMain = useAtomValue(
    botEnvironment.ensureMainThread.permissionAtom(props.environmentId),
  );

  const createHandoff = useAtomCommand(botEnvironment.handoffsCreate);
  const cancelHandoff = useAtomCommand(botEnvironment.handoffsCancel);
  const ensureMainThread = useAtomCommand(botEnvironment.ensureMainThread);

  const [targetHandle, setTargetHandle] = useState<string>(() => peerBots[0]?.handle ?? "");
  const [prompt, setPrompt] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [cancellingId, setCancellingId] = useState<BotHandoffId | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const activeTarget =
    targetHandle && peerBots.some((candidate) => candidate.handle === targetHandle)
      ? targetHandle
      : (peerBots[0]?.handle ?? "");

  const handleCreate = async () => {
    if (isArchived || !canCreate || submitting || !activeTarget || prompt.trim().length === 0)
      return;
    setSubmitting(true);
    setErrorMessage(null);
    let sourceThreadId: ThreadId | null = props.bot.mainThreadId;
    if (!sourceThreadId) {
      if (!canEnsureMain) {
        setSubmitting(false);
        setErrorMessage(gt("Cannot start a handoff without a main thread."));
        return;
      }
      const ensured = await ensureMainThread({
        environmentId: props.environmentId,
        input: { botId: props.bot.id },
      });
      if (ensured._tag === "Failure") {
        setSubmitting(false);
        if (!isAtomCommandInterrupted(ensured)) {
          const failure = squashAtomCommandFailure(ensured);
          setErrorMessage(
            failure instanceof Error ? failure.message : gt("Failed to open source thread."),
          );
        }
        return;
      }
      sourceThreadId = ensured.value.threadId;
    }

    const result = await createHandoff({
      environmentId: props.environmentId,
      input: {
        fromBotId: props.bot.id,
        toBotIdOrHandle: activeTarget,
        sourceThreadId,
        prompt: prompt.trim(),
      },
    });
    setSubmitting(false);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        const failure = squashAtomCommandFailure(result);
        setErrorMessage(
          failure instanceof Error ? failure.message : gt("Failed to create handoff."),
        );
      }
      return;
    }
    setPrompt("");
  };

  const handleCancel = async (handoff: BotHandoff) => {
    if (!canCancel || cancellingId !== null) return;
    setCancellingId(handoff.id);
    setErrorMessage(null);
    const result = await cancelHandoff({
      environmentId: props.environmentId,
      input: { handoffId: handoff.id },
    });
    setCancellingId(null);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setErrorMessage(failure instanceof Error ? failure.message : gt("Failed to cancel handoff."));
    }
  };

  return (
    <View className="gap-4">
      {errorMessage ? <ErrorBanner message={errorMessage} /> : null}
      {handoffsQuery.error ? <ErrorBanner message={handoffsQuery.error} /> : null}

      <ListSection title={gt("Delegate to another bot")}>
        <View className="gap-3 p-4">
          {peerBots.length === 0 ? (
            <Text textRole="footnote" className="text-foreground-muted">
              {gt("Create another active bot in this environment to delegate work.")}
            </Text>
          ) : (
            <>
              <View className="flex-row flex-wrap gap-2">
                {peerBots.map((peer) => (
                  <Chip
                    key={peer.id}
                    size="small"
                    label={`@${peer.handle}`}
                    selected={activeTarget === peer.handle}
                    onPress={() => setTargetHandle(peer.handle)}
                  />
                ))}
              </View>
              <TextInput
                value={prompt}
                onChangeText={setPrompt}
                placeholder={gt("Describe the task to hand off…")}
                multiline
                numberOfLines={3}
                className="min-h-[76px] rounded-xl border border-border bg-screen px-3.5 py-2.5 text-base text-foreground"
                placeholderTextColor="#888888"
                textAlignVertical="top"
              />
              <Button
                label={gt("Create handoff")}
                tone="primary"
                size="compact"
                loading={submitting}
                disabled={
                  isArchived ||
                  !canCreate ||
                  submitting ||
                  !activeTarget ||
                  prompt.trim().length === 0
                }
                onPress={() => void handleCreate()}
              />
            </>
          )}
        </View>
      </ListSection>

      <ListSection title={gt("Handoff history")}>
        {handoffsQuery.isPending && handoffs.length === 0 ? (
          <View className="items-center py-6">
            <AppActivityIndicator />
          </View>
        ) : handoffs.length === 0 ? (
          <View className="p-4">
            <Text textRole="footnote" className="text-foreground-muted">
              {gt("No handoffs yet.")}
            </Text>
          </View>
        ) : (
          handoffs.map((handoff, index) => {
            const fromBot = botById.get(handoff.fromBotId);
            const toBot = botById.get(handoff.toBotId);
            const active = handoff.status === "pending" || handoff.status === "working";
            return (
              <View
                key={handoff.id}
                className={cn("gap-2 px-4 py-3", index > 0 && "border-t border-border")}
              >
                <View className="flex-row items-center justify-between gap-2">
                  <Text className="text-sm font-t3-semibold text-foreground">
                    {`@${fromBot?.handle ?? handoff.fromBotId} → @${toBot?.handle ?? handoff.toBotId}`}
                  </Text>
                  <Text textRole="caption" className="text-foreground-muted">
                    {handoff.status}
                  </Text>
                </View>
                <Text textRole="footnote" className="text-foreground" numberOfLines={3}>
                  {handoff.prompt}
                </Text>
                {handoff.summary ? (
                  <Text textRole="caption" className="text-foreground-muted" numberOfLines={3}>
                    {handoff.summary}
                  </Text>
                ) : null}
                <View className="flex-row items-center gap-2 pt-0.5">
                  {handoff.targetThreadId ? (
                    <Pressable
                      accessibilityRole="button"
                      onPress={() => props.onOpenThread(handoff.targetThreadId!)}
                      className="rounded-full bg-subtle px-3 py-1.5 active:opacity-70"
                    >
                      <Text textRole="caption" className="font-t3-medium text-foreground">
                        {gt("Open thread")}
                      </Text>
                    </Pressable>
                  ) : null}
                  {active ? (
                    <Button
                      label={gt("Cancel handoff")}
                      tone="danger"
                      size="compact"
                      loading={cancellingId === handoff.id}
                      disabled={!canCancel || cancellingId !== null}
                      onPress={() => void handleCancel(handoff)}
                    />
                  ) : null}
                </View>
              </View>
            );
          })
        )}
      </ListSection>
    </View>
  );
}
