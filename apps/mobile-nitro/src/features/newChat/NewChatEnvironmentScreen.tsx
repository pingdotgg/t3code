import { MACHINE_SYMBOLS } from "@t3tools/client-runtime/machine-symbols";
import { useAtomValue } from "@effect/atom-react";
import { findSameRepositoryFolderProject } from "@t3tools/client-runtime/state/project-grouping";
import { readRefExists } from "@t3tools/client-runtime/state/vcs";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import { msg } from "gt-i18n";
import { useEffect, useRef, useState } from "react";
import { useNavigation } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { environmentCatalog, environmentPresentations } from "../../state/environments.ts";
import { type NewChatDraft, newChatDraftAtom, updateNewChat } from "../../state/newChat.ts";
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
import { openScratchProject, reportScratchFailure } from "./scratchProject.ts";

function EnvironmentRow(props: {
  readonly environmentId: EnvironmentId;
  readonly title: string;
  readonly pinned: boolean;
  readonly selected: boolean;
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
    <View>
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
              MACHINE_SYMBOLS[resolveEnvironmentMachineKind(presentation?.serverConfig ?? null)]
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
          accessibilityTitle={
            props.pinned
              ? m(msg`Unpin ${{ title: props.title }}`)
              : m(msg`Pin ${{ title: props.title }}`)
          }
          layout={{ width: 40, minHeight: 44, alignItems: "center", justifyContent: "center" }}
        >
          <Icon name="pin" size={14} color={props.pinned ? theme.foreground : theme.iconMuted} />
        </Pressable>
        <Pressable
          onPress={() => setExpanded(!expanded)}
          accessibilityTitle={
            expanded
              ? m(msg`Collapse details for ${{ environment: props.title }}`)
              : m(msg`Expand details for ${{ environment: props.title }}`)
          }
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

const scratchRootOf = (environmentId: EnvironmentId) =>
  appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId))?.scratchWorkspaceRoot ??
  null;

function EnvironmentPicker(props: { readonly draft: NewChatDraft }) {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation();
  const { targets, allProjects, environmentId, isScratchDraft, project, workspaceMode } =
    useNewChatContext(props.draft);
  const opening = useRef<AbortController | null>(null);
  useEffect(() => () => opening.current?.abort(), []);
  /** Creates the folder on a machine that has none yet, so the chat stays without a project. */
  const moveScratch = async (chosen: EnvironmentId) => {
    const connected = targets.find((entry) => entry.environmentId === chosen)?.connected;
    if (!connected || scratchRootOf(chosen) === null) {
      alert(
        m(msg("Could not start without a project")),
        m(msg("This machine cannot start threads without a project.")),
      );
      return;
    }
    const request = new AbortController();
    opening.current = request;
    const result = await openScratchProject(chosen, request.signal);
    if (request.signal.aborted || appAtomRegistry.get(newChatDraftAtom) !== props.draft) return;
    if (result._tag === "Failure") {
      reportScratchFailure(result);
      return;
    }
    updateNewChat({ environmentId: chosen, projectId: result.value.id });
    navigation.goBack();
  };
  const select = (chosen: EnvironmentId) => {
    opening.current?.abort();
    if (chosen !== environmentId) {
      // An open project at the same folder of the repository on the other machine, else the same title.
      const onChosen = allProjects.filter((entry) => entry.environmentId === chosen);
      const match = isScratchDraft
        ? onChosen.find((entry) => isScratchProject(entry, scratchRootOf(chosen)))
        : ((project ? findSameRepositoryFolderProject(project, onChosen) : undefined) ??
          onChosen.find((entry) => entry.title === project?.title));
      if (isScratchDraft && match === undefined) {
        void moveScratch(chosen);
        return;
      }
      // A base picked for a new worktree goes along; one the destination lacks falls back below.
      const base =
        match !== undefined && match.workspaceRoot !== "" && workspaceMode === "worktree"
          ? props.draft.baseBranch
          : null;
      updateNewChat({
        environmentId: chosen,
        projectId: match?.id ?? null,
        baseBranch: base,
        repositories: null,
      });
      if (match !== undefined && base !== null) {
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
        onPress={() => select(target.environmentId)}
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
