import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  dirtyTrackedRepositoriesKey,
  dirtyTrackedRepositoriesNotice,
  LEAVE_DIRTY_TRACKED_REPOSITORIES_LABEL,
  RECHECK_DIRTY_TRACKED_REPOSITORIES_LABEL,
} from "@t3tools/client-runtime/handoff-request";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { threadHandoffEnvironment } from "../../state/peerLinks.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { threadOutboxAtom } from "../../state/threadOutbox.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { Switch } from "../../ui/Switch.tsx";
import { useTheme } from "../../ui/theme.ts";
import { impactHaptic } from "../../ui/uikit.ts";
import { useHandoffProject } from "./useHandoffProject.tsx";

/**
 * apps/mobile's ThreadHandoffSheet: lists the linked machines a thread can move to.
 * Picking one starts the move and closes the sheet; the thread's own notice shows progress.
 */
export function ThreadHandoffSheet() {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const params = useRoute().params as DetailRoutes["ThreadHandoff"];
  const { environmentId, threadId } = params;
  const optionsAtom = threadHandoffEnvironment.options({ environmentId, input: { threadId } });
  const targets = useAtomValue(optionsAtom);
  const refreshTargets = useAtomRefresh(optionsAtom);
  const targetsData = AsyncResult.getOrElse(targets, () => null);
  const targetsError =
    targets._tag === "Failure"
      ? (errorDisplayMessage(Cause.squash(targets.cause), m) ??
        m(msg("Could not load linked machines.")))
      : null;
  const [picked, setPicked] = useState<EnvironmentId>();
  const [leaveDirtyBehindFor, setLeaveDirtyBehindFor] = useState<string | null>(null);
  const [starting, setStarting] = useState<EnvironmentId | null>(null);
  const [error, setError] = useState<string | null>(null);
  const outboxWaiting = useAtomValue(threadOutboxAtom, (entries) =>
    entries.some((entry) => entry.environmentId === environmentId && entry.threadId === threadId),
  );

  const choose = async (target: EnvironmentId, projectId?: ProjectId) => {
    impactHaptic();
    setStarting(target);
    setError(null);
    const result = await runAtomCommand(
      appAtomRegistry,
      threadHandoffEnvironment.start,
      {
        environmentId,
        input: {
          threadId,
          environmentId: target,
          ...(projectId === undefined ? {} : { projectId }),
          ...(leaveDirtyBehind ? { leaveDirtyTrackedRepositoriesBehind: true } : {}),
        },
      },
      { reportFailure: false },
    );
    setStarting(null);
    if (result._tag === "Success") {
      if (navigation.isFocused()) navigation.goBack();
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    const failure = squashAtomCommandFailure(result);
    setError(failure instanceof Error ? failure.message : mNow(msg("Could not move the thread.")));
  };

  const options = targetsData?.options ?? [];
  const dirtyRepos = targetsData?.dirtyTrackedRepositories ?? [];
  const dirtyKey = dirtyTrackedRepositoriesKey(dirtyRepos);
  const leaveDirtyBehind = dirtyKey !== null && leaveDirtyBehindFor === dirtyKey;
  const dirtyBlocked = dirtyKey !== null && !leaveDirtyBehind;
  const chosen = options.find((option) => option.environmentId === picked);
  const needsProject = chosen?.projectSelectionRequired === true;
  const project = useHandoffProject(
    { environmentId, threadId },
    picked,
    needsProject,
    starting !== null || outboxWaiting || dirtyBlocked,
    chosen?.projectChoices,
    undefined,
    leaveDirtyBehind,
  );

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
      {dirtyRepos.length > 0 ? (
        <GroupedSection>
          <View layout={{ padding: 14, gap: 10 }}>
            <Text fontSize={13} lineHeight={18} color={theme.foreground}>
              {dirtyTrackedRepositoriesNotice(dirtyRepos, m)}
            </Text>
            <View
              layout={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 12,
              }}
            >
              <View layout={{ flex: 1 }}>
                <Text fontSize={13} fontWeight="medium" color={theme.foreground}>
                  {m(LEAVE_DIRTY_TRACKED_REPOSITORIES_LABEL)}
                </Text>
              </View>
              <Switch
                accessibilityTitle={m(LEAVE_DIRTY_TRACKED_REPOSITORIES_LABEL)}
                value={leaveDirtyBehind}
                disabled={starting !== null || outboxWaiting}
                onChange={(checked) => setLeaveDirtyBehindFor(checked ? dirtyKey : null)}
              />
            </View>
            <Button
              label={m(RECHECK_DIRTY_TRACKED_REPOSITORIES_LABEL)}
              tone="secondary"
              compact
              disabled={starting !== null || outboxWaiting || targets.waiting}
              onPress={refreshTargets}
            />
          </View>
        </GroupedSection>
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
            const disabled =
              (option.reason !== null && !option.projectSelectionRequired) ||
              starting !== null ||
              outboxWaiting ||
              dirtyBlocked;
            const selected = picked === option.environmentId;
            return (
              <Pressable
                key={option.environmentId}
                onPress={() => {
                  if (disabled) return;
                  if (option.projectSelectionRequired) setPicked(option.environmentId);
                  else void choose(option.environmentId);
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
                    {starting === option.environmentId
                      ? m(msg`Moving to ${{ machine: option.label }}…`)
                      : option.label}
                  </Text>
                  {option.reason === null ? null : (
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
      {project.picker}
      {needsProject && picked !== undefined && (project.clone || project.projectId) ? (
        <Button
          label={project.clone ? m(msg("Add project and move")) : m(msg("Move"))}
          tone="primary"
          fullWidth
          disabled={starting !== null || outboxWaiting || dirtyBlocked}
          onPress={() => {
            if (project.clone) project.clone();
            else void choose(picked, project.projectId);
          }}
        />
      ) : null}
      {error === null ? null : (
        <Text fontSize={14} color={theme.danger}>
          {error}
        </Text>
      )}
    </ScrollPage>
  );
}
