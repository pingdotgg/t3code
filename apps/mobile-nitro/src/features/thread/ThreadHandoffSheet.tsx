import { machineSwitchDraftBlocker } from "@t3tools/client-runtime/secret-request";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { composerDraftsAtom } from "../../state/composerDrafts.ts";
import { connectedEnvironmentIdsAtom } from "../../state/threadList.ts";
import { handoffDestinations } from "@t3tools/client-runtime/connection";
import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { threadMoveWaitsForWork } from "@t3tools/client-runtime/state/peerLinks";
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
import { threadHandoffEnvironment, writableEnvironmentIdsAtom } from "../../state/peerLinks.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { threadOutboxAtom } from "../../state/threadOutbox.ts";
import { environmentThreadShells } from "../../state/threads.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { impactHaptic } from "../../ui/uikit.ts";
import {
  ConnectionSummaryLine,
  useConnectionSummary,
} from "../settings/EnvironmentConnectionStatus.tsx";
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
  const { environmentId, threadId, waitForPrompt, preferredDestinationId } = params;
  const targets = useAtomValue(
    threadHandoffEnvironment.options({ environmentId, input: { threadId } }),
  );
  const targetsData = AsyncResult.getOrElse(targets, () => null);
  const targetsError =
    targets._tag === "Failure"
      ? (errorDisplayMessage(Cause.squash(targets.cause), m) ??
        m(msg("Could not load linked machines.")))
      : null;
  const [picked, setPicked] = useState(preferredDestinationId);
  const [starting, setStarting] = useState<EnvironmentId | null>(null);
  const [error, setError] = useState<string | null>(null);
  const outboxWaiting = useAtomValue(threadOutboxAtom, (entries) =>
    entries.some((entry) => entry.environmentId === environmentId && entry.threadId === threadId),
  );
  const shell = useAtomValue(environmentThreadShells.threadShellAtom({ environmentId, threadId }));
  const waitsForWork = shell !== null && threadMoveWaitsForWork(shell);
  const connected = useAtomValue(connectedEnvironmentIdsAtom);
  const draftKey = scopedThreadKey({ environmentId, threadId });
  const draftBlocker = useAtomValue(composerDraftsAtom, (drafts) =>
    waitForPrompt ? machineSwitchDraftBlocker(drafts[draftKey]?.text ?? "", m) : null,
  );
  const blocked =
    draftBlocker !== null || outboxWaiting || waitsForWork || !connected.includes(environmentId);
  const { presentation, summary } = useConnectionSummary(environmentId);
  const hostLabel = presentation?.entry.target.label;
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
          ...(waitForPrompt ? { waitForPrompt } : {}),
        },
      },
      { reportFailure: false },
    );
    setStarting(null);
    if (result._tag === "Success") {
      // Dismissed meanwhile, a plain goBack would pop the screen underneath instead.
      if (navigation.isFocused()) navigation.goBack();
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    const failure = squashAtomCommandFailure(result);
    setError(failure instanceof Error ? failure.message : mNow(msg("Could not move the thread.")));
  };

  const options = handoffDestinations(
    targetsData?.options ?? [],
    connected,
    hostLabel,
    waitForPrompt,
    useAtomValue(writableEnvironmentIdsAtom),
    m,
  );
  const chosen = options.find((option) => option.environmentId === picked && option.movable);
  const needsProject = chosen?.projectSelectionRequired === true;
  const project = useHandoffProject(
    { environmentId, threadId },
    chosen?.environmentId,
    needsProject,
    starting !== null || blocked,
    chosen?.projectChoices,
    undefined,
    waitForPrompt,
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
        {waitForPrompt ? ` ${m(msg("It waits there for your next message."))}` : ""}
      </Text>
      {hostLabel === undefined ? null : (
        <View layout={{ gap: 4 }}>
          <Text fontSize={16} fontWeight="medium" color={theme.foreground}>
            {m(msg`Now on ${{ machine: hostLabel }}`)}
          </Text>
          <ConnectionSummaryLine {...summary} />
        </View>
      )}
      {waitsForWork ? (
        <Text fontSize={14} color={theme.secondary}>
          {m(msg("This thread is still working. Stop it or let it finish, then move it."))}
        </Text>
      ) : null}
      {draftBlocker !== null ? (
        <Text fontSize={14} color={theme.danger}>
          {draftBlocker}
        </Text>
      ) : null}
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
            const { movable } = option;
            const disabled = !movable || starting !== null || blocked;
            const selected = chosen?.environmentId === option.environmentId;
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
                  <ConnectionSummaryLine {...option.status} />
                </View>
                {selected ? <Icon name="checkmark" size={16} color={theme.primary} /> : null}
              </Pressable>
            );
          })}
        </GroupedSection>
      )}
      {project.picker}
      {chosen && (!needsProject || project.clone || project.projectId) ? (
        <Button
          label={project.clone ? m(msg("Add project and move")) : m(msg("Move"))}
          tone="primary"
          fullWidth
          disabled={starting !== null || blocked}
          onPress={() => {
            if (project.clone) project.clone();
            else void choose(chosen.environmentId, project.projectId);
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
