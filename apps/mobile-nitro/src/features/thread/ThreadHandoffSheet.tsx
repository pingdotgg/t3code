import { handoffTargetMode } from "@t3tools/client-runtime/handoff-request";
import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ThreadHandoffStartInput } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-i18n";
import { useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { threadHandoffEnvironment, useCanMoveThreads } from "../../state/peerLinks.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { threadOutboxAtom } from "../../state/threadOutbox.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert, impactHaptic } from "../../ui/uikit.ts";
import { useHandoffProject } from "./useHandoffProject.tsx";

export function ThreadHandoffSheet() {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const params = useRoute().params as DetailRoutes["ThreadHandoff"];
  const { environmentId, threadId } = params;
  const targets = useAtomValue(
    threadHandoffEnvironment.options({ environmentId, input: { threadId } }),
  );
  const targetsData = AsyncResult.getOrElse(targets, () => null);
  const targetsError =
    targets._tag === "Failure"
      ? (errorDisplayMessage(Cause.squash(targets.cause), m) ??
        m(msg("Could not load linked machines.")))
      : null;
  const [picked, setPicked] = useState<EnvironmentId>();
  const canMove = useCanMoveThreads(environmentId);
  const outboxWaiting = useAtomValue(threadOutboxAtom, (entries) =>
    entries.some((entry) => entry.environmentId === environmentId && entry.threadId === threadId),
  );

  // The RPC can wait for the clone. Return to the thread so the user can cancel it.
  const choose = async (input: ThreadHandoffStartInput) => {
    if (!navigation.isFocused()) return;
    impactHaptic();
    navigation.goBack();
    const result = await runAtomCommand(
      appAtomRegistry,
      threadHandoffEnvironment.start,
      { environmentId, input },
      { reportFailure: false },
    );
    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
    const failure = squashAtomCommandFailure(result);
    alert(
      mNow(msg("Could not move the thread.")),
      failure instanceof Error ? failure.message : mNow(msg("Try again.")),
    );
  };

  const options = targetsData?.options ?? [];
  const chosen = options.find((option) => option.environmentId === picked);
  const project = useHandoffProject({ environmentId, threadId }, chosen, !canMove || outboxWaiting);

  return (
    <ScrollPage
      gap={16}
      paddingTop={16}
      paddingBottom={24}
      paddingHorizontal={20}
      background={theme.sheet}
    >
      <Text fontSize={14} lineHeight={20} color={theme.secondary}>
        {m(
          msg(
            "The thread moves with its conversation and its code, including commits you have not pushed and uncommitted changes. This copy becomes read-only.",
          ),
        )}
      </Text>
      {outboxWaiting ? (
        <Text fontSize={14} color={theme.danger}>
          {m(msg("A message is still waiting to send from this device. Send or discard it first."))}
        </Text>
      ) : null}
      {targetsData === null ? (
        <Text fontSize={14} color={theme.muted}>
          {targetsError ?? m(msg("Asking linked machines…"))}
        </Text>
      ) : options.length === 0 ? (
        <Text fontSize={14} color={theme.muted}>
          {m(msg("This machine has no linked machines. Link one in Settings on desktop or web."))}
        </Text>
      ) : (
        <GroupedSection>
          {options.map((option) => {
            const mode = handoffTargetMode(option);
            const disabled = mode === "disabled" || !canMove || outboxWaiting;
            const selected = picked === option.environmentId;
            return (
              <Pressable
                key={option.environmentId}
                onPress={() => {
                  if (disabled) return;
                  if (mode === "project") setPicked(option.environmentId);
                  else if (mode === "move")
                    void choose({ threadId, environmentId: option.environmentId });
                }}
                layout={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 12,
                  minHeight: 54,
                  paddingLeft: 16,
                  paddingRight: 16,
                  paddingTop: 12,
                  paddingBottom: 12,
                }}
                style={{ opacity: disabled ? 0.5 : 1 }}
              >
                <View layout={{ flex: 1, gap: 2 }}>
                  <Text fontSize={16} fontWeight="bold" color={theme.foreground}>
                    {option.label}
                  </Text>
                  {option.reason === null || option.canProvisionProject ? null : (
                    <Text fontSize={12} color={theme.muted}>
                      {option.reason}
                    </Text>
                  )}
                </View>
                {selected ? <Icon name="checkmark" size={16} color={theme.primary} /> : null}
              </Pressable>
            );
          })}
        </GroupedSection>
      )}
      {chosen ? (
        <View layout={{ gap: 12 }}>
          {project.details}
          {project.picker}
          <Button
            label={project.action.label}
            tone="primary"
            fullWidth
            disabled={project.disabled}
            onPress={() => {
              if (project.action.kind === "folder") project.clone?.();
              else if (project.action.kind === "move") void choose(project.action.input);
            }}
          />
          {project.action.chooseFolder ? (
            <Button
              tone="text"
              fullWidth
              label={m(msg("Choose folder…"))}
              disabled={project.disabled}
              onPress={() => project.clone?.()}
            />
          ) : null}
        </View>
      ) : null}
    </ScrollPage>
  );
}
