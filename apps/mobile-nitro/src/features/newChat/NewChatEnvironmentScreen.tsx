import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { matchEnvironmentProject } from "@t3tools/client-runtime/state/project-grouping";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { readRefExists } from "@t3tools/client-runtime/state/vcs";
import {
  type EnvironmentId,
  type ProjectId,
  resolveEnvironmentMachineKind,
} from "@t3tools/contracts";
import { isTriagePrompt, replaceTriagePlaybookLink } from "@t3tools/shared/triagePrompt";
import { msg } from "gt-i18n";
import { useEffect, useRef, useState } from "react";
import { useNavigation } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { readComposerDraft, setComposerDraftText } from "../../state/composerDrafts.ts";
import { environmentCatalog, environmentPresentations } from "../../state/environments.ts";
import {
  type NewChatDraft,
  newChatDraftAtom,
  newChatSourceEnvironmentId,
  updateNewChat,
} from "../../state/newChat.ts";
import { projectEnvironment } from "../../state/projects.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { vcsEnvironment } from "../../state/vcs.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert } from "../../ui/uikit.ts";
import { ENVIRONMENT_MACHINE_SYMBOLS } from "../home/ThreadListRow.tsx";
import { nitroClientMetadata } from "../triage/useStartTriage.ts";
import {
  ConnectionDiagnosisDetails,
  reconnectEnvironment,
  setEnvironmentPinned,
} from "../settings/EnvironmentRows.tsx";
import {
  connectionDiagnosis,
  connectionState,
  environmentStatusText,
  phaseColor,
} from "../settings/environmentStatus.ts";
import { useNewChatContext } from "./newChatContext.ts";

function EnvironmentRow(props: {
  readonly environmentId: EnvironmentId;
  readonly title: string;
  readonly pinned: boolean;
  readonly selected: boolean;
  readonly busy?: boolean;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const [expanded, setExpanded] = useState(false);
  const presentation = useAtomValue(environmentPresentations.presentationAtom(props.environmentId));
  const state = connectionState(useAtomValue(environmentCatalog.stateAtom(props.environmentId)));
  const diagnosis = connectionDiagnosis(presentation, state, m);
  const connection = presentation?.connection;
  const status =
    diagnosis?.headline ??
    (connection === undefined
      ? m(msg("Offline"))
      : // An unsupported client's error is its explanation; other errors show in the details.
        environmentStatusText(
          connection.phase === "unsupported" ? connection : { ...connection, error: null },
          m,
        ));
  return (
    <View style={{ opacity: props.busy === true ? 0.5 : 1 }}>
      <View layout={{ flexDirection: "row", alignItems: "center" }}>
        <Pressable
          onPress={props.onPress}
          layout={{
            flex: 1,
            flexDirection: "row",
            alignItems: "center",
            gap: 11,
            minHeight: 64,
            paddingLeft: 14,
            paddingRight: 16,
            paddingTop: 12,
            paddingBottom: 12,
          }}
        >
          <Icon
            name={
              ENVIRONMENT_MACHINE_SYMBOLS[
                resolveEnvironmentMachineKind(presentation?.serverConfig ?? null)
              ]
            }
            size={20}
            color={theme.iconMuted}
          />
          <View layout={{ flex: 1, gap: 4 }}>
            <Text
              fontSize={16}
              fontWeight="medium"
              color={theme.foreground}
              numberOfLines={1}
              iosRenderer="label"
            >
              {props.title}
            </Text>
            <View layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
              <View
                layout={{ width: 6, height: 6 }}
                style={{
                  background: phaseColor(theme, connection?.phase ?? "offline"),
                  cornerRadius: 3,
                }}
              />
              <Text fontSize={12} color={theme.muted} numberOfLines={2} layout={{ flexShrink: 1 }}>
                {status}
              </Text>
            </View>
          </View>
          {props.selected ? <Icon name="checkmark" size={16} color={theme.foreground} /> : null}
        </Pressable>
        <Pressable
          onPress={() => setEnvironmentPinned(props.environmentId, !props.pinned)}
          layout={{ width: 40, minHeight: 44, alignItems: "center", justifyContent: "center" }}
        >
          <Icon name="pin" size={14} color={props.pinned ? theme.foreground : theme.iconMuted} />
        </Pressable>
        <Pressable
          onPress={() => setExpanded(!expanded)}
          layout={{ width: 44, minHeight: 44, alignItems: "center", justifyContent: "center" }}
        >
          <Icon name={expanded ? "chevron.up" : "chevron.down"} size={13} color={theme.iconMuted} />
        </Pressable>
      </View>
      {expanded ? (
        <View layout={{ gap: 12, paddingLeft: 16, paddingRight: 16, paddingBottom: 16 }}>
          {diagnosis === null ? (
            <Text fontSize={14} color={theme.muted} numberOfLines={0}>
              {status}
            </Text>
          ) : (
            <ConnectionDiagnosisDetails hostLabel={props.title} diagnosis={diagnosis} />
          )}
          {state.retryAt ? (
            <Text fontSize={14} color={theme.muted} numberOfLines={0}>
              {m(msg`Next reconnect at ${{ time: new Date(state.retryAt).toLocaleTimeString() }}`)}
            </Text>
          ) : null}
          {connection?.phase === "connected" ? null : (
            <Button
              label={m(msg("Reconnect now"))}
              onPress={() => reconnectEnvironment(props.environmentId)}
            />
          )}
        </View>
      ) : null}
    </View>
  );
}

function EnvironmentPicker(props: { readonly draft: NewChatDraft }) {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation();
  const { targets, allProjects, environmentId, project, isScratchDraft, workspaceMode } =
    useNewChatContext(props.draft);
  const pendingSwitchRef = useRef<AbortController | null>(null);
  const [switchingToEnvironmentId, setSwitchingToEnvironmentId] = useState<EnvironmentId | null>(
    null,
  );
  useEffect(() => {
    const cancel = () => {
      pendingSwitchRef.current?.abort();
      pendingSwitchRef.current = null;
      setSwitchingToEnvironmentId(null);
    };
    const offBlur = navigation.addListener("blur", cancel);
    return () => {
      offBlur();
      cancel();
    };
  }, [navigation]);

  const select = async (chosen: EnvironmentId) => {
    if (chosen === environmentId) {
      pendingSwitchRef.current?.abort();
      pendingSwitchRef.current = null;
      setSwitchingToEnvironmentId(null);
      navigation.goBack();
      return;
    }
    const sourceEnvironmentId = newChatSourceEnvironmentId(props.draft, environmentId);
    const sourceKey =
      sourceEnvironmentId === null ? null : `${sourceEnvironmentId}:${props.draft.threadId}`;
    const triageDraft =
      sourceEnvironmentId !== null &&
      sourceEnvironmentId !== chosen &&
      sourceKey !== null &&
      isTriagePrompt(readComposerDraft(sourceKey).text);

    pendingSwitchRef.current?.abort();
    pendingSwitchRef.current = null;
    setSwitchingToEnvironmentId(null);

    let preparedTriagePrompt: string | null = null;
    let scratchProjectId: ProjectId | null = null;
    if (isScratchDraft || triageDraft) {
      const request = new AbortController();
      pendingSwitchRef.current = request;
      setSwitchingToEnvironmentId(chosen);
      const triage = triageDraft
        ? await runAtomCommand(
            appAtomRegistry,
            serverEnvironment.prepareTriage,
            { environmentId: chosen, input: { client: nitroClientMetadata() } },
            { reportFailure: false, signal: request.signal },
          )
        : null;
      const scratch =
        isScratchDraft && triage?._tag !== "Failure"
          ? await runAtomCommand(
              appAtomRegistry,
              projectEnvironment.openScratch,
              { environmentId: chosen, input: {} },
              { reportFailure: false, signal: request.signal },
            )
          : null;
      if (request.signal.aborted || pendingSwitchRef.current !== request) return;
      pendingSwitchRef.current = null;
      setSwitchingToEnvironmentId(null);
      if (!navigation.isFocused() || appAtomRegistry.get(newChatDraftAtom) !== props.draft) return;
      if (triage?._tag === "Failure") {
        if (!isAtomCommandInterrupted(triage)) {
          alert(
            mNow(msg("Could not switch machine")),
            errorDisplayMessage(squashAtomCommandFailure(triage), mNow) ??
              mNow(msg("The server could not prepare triage.")),
          );
        }
        return;
      }
      if (scratch?._tag === "Failure") {
        if (!isAtomCommandInterrupted(scratch)) {
          alert(
            mNow(msg("Could not switch machine")),
            errorDisplayMessage(squashAtomCommandFailure(scratch), mNow) ??
              mNow(msg("The folder for threads without a project could not be created.")),
          );
        }
        return;
      }
      if (triage?._tag === "Success") preparedTriagePrompt = triage.value.prompt;
      if (scratch?._tag === "Success") scratchProjectId = scratch.value.id;
    }

    if (isScratchDraft) {
      if (scratchProjectId === null) return;
      const moved = updateNewChat(
        {
          environmentId: chosen,
          projectId: scratchProjectId,
          workspaceMode: "local",
          baseBranch: null,
          repositories: null,
        },
        { fromEnvironmentId: environmentId },
      );
      if (moved && preparedTriagePrompt !== null) {
        const destKey = `${chosen}:${props.draft.threadId}`;
        const text = readComposerDraft(destKey).text;
        const nextText = replaceTriagePlaybookLink(text, preparedTriagePrompt);
        if (nextText !== text) setComposerDraftText(destKey, nextText);
      }
      navigation.goBack();
      return;
    }

    const match = matchEnvironmentProject(
      allProjects.filter((entry) => entry.environmentId === chosen),
      project,
    );
    // A base picked for a new worktree goes along; one the destination lacks falls back below.
    const base =
      match !== null && match.workspaceRoot !== "" && workspaceMode === "worktree"
        ? props.draft.baseBranch
        : null;
    const moved = updateNewChat(
      {
        environmentId: chosen,
        projectId: match?.id ?? null,
        baseBranch: base,
        repositories: null,
      },
      { fromEnvironmentId: environmentId },
    );
    if (moved && preparedTriagePrompt !== null) {
      const destKey = `${chosen}:${props.draft.threadId}`;
      const text = readComposerDraft(destKey).text;
      const nextText = replaceTriagePlaybookLink(text, preparedTriagePrompt);
      if (nextText !== text) setComposerDraftText(destKey, nextText);
    }
    if (match !== null && base !== null) {
      void readRefExists(appAtomRegistry, vcsEnvironment.readRefs, {
        environmentId: chosen,
        cwd: match.workspaceRoot,
        name: base,
      }).then((exists) => {
        const draft = appAtomRegistry.get(newChatDraftAtom);
        if (
          exists === false &&
          draft?.environmentId === chosen &&
          draft.projectId === match.id &&
          draft.baseBranch === base
        )
          updateNewChat({ baseBranch: null });
      });
    }
    navigation.goBack();
  };
  const pinnedTargets = targets.filter((target) => target.pinned);
  const otherTargets = targets.filter((target) => !target.pinned);
  const renderRows = (items: typeof targets) =>
    items.map((target) => (
      <EnvironmentRow
        key={target.environmentId}
        environmentId={target.environmentId}
        title={target.label}
        pinned={target.pinned}
        selected={target.environmentId === environmentId}
        busy={switchingToEnvironmentId === target.environmentId}
        onPress={() => void select(target.environmentId)}
      />
    ));
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar title={{ text: m(msg("Environment")) }} />
      <ScrollPage paddingTop={16} paddingBottom={24} paddingHorizontal={16}>
        {pinnedTargets.length > 0 ? (
          <View layout={{ gap: 20 }}>
            <GroupedSection
              key="pinned"
              title={m(msg({ context: "section heading for pinned environments" })`Pinned`)}
            >
              {renderRows(pinnedTargets)}
            </GroupedSection>
            {otherTargets.length > 0 ? (
              <GroupedSection
                key="other"
                title={m(
                  msg({ context: "section heading for unpinned environments" })`Other environments`,
                )}
              >
                {renderRows(otherTargets)}
              </GroupedSection>
            ) : null}
          </View>
        ) : (
          <GroupedSection key="environments">{renderRows(targets)}</GroupedSection>
        )}
      </ScrollPage>
    </View>
  );
}

/** apps/mobile's NewTaskEnvironment picker: each enabled environment with its connection status. */
export function NewChatEnvironmentScreen() {
  const draft = useAtomValue(newChatDraftAtom);
  return draft === null ? null : <EnvironmentPicker draft={draft} />;
}
