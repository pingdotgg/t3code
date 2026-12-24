import { clockOptions } from "@t3tools/client-runtime/clock-format";
import { draftBalanceAtom, keepDraftMachine } from "@t3tools/client-runtime/load-balancing";
import { useAtomValue } from "@effect/atom-react";
import { readRefExists } from "@t3tools/client-runtime/state/vcs";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import { msg } from "gt-i18n";
import { useState } from "react";
import { useNavigation } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { environmentCatalog, environmentPresentations } from "../../state/environments.ts";
import {
  type NewChatDraft,
  balanceNewChat,
  moveNewChatContent,
  newChatDraftAtom,
  offersAutoBalance,
  updateNewChat,
} from "../../state/newChat.ts";
import { readDraftAttachments } from "../../state/composerAttachments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { vcsEnvironment } from "../../state/vcs.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { showAlert } from "../../ui/uikit.ts";
import { ENVIRONMENT_MACHINE_SYMBOLS } from "../home/ThreadListRow.tsx";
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
              {m(
                msg`Next reconnect at ${{ time: new Date(state.retryAt).toLocaleTimeString(undefined, clockOptions()) }}`,
              )}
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
  const { targets, allProjects, environmentId, project, workspaceMode, isScratchDraft } =
    useNewChatContext(props.draft);
  const balance = useAtomValue(draftBalanceAtom(props.draft.threadId));
  const offersAuto = project !== null && !isScratchDraft && offersAutoBalance(project);
  const auto = offersAuto && balance.auto;
  const chooseAuto = () => {
    if (project === null) return;
    const { threadId } = props.draft;
    if (readDraftAttachments(`${project.environmentId}:${threadId}`).length > 0) {
      void showAlert(
        m(msg("Keep attachments on this machine")),
        m(
          msg(
            "Remove attachments before choosing automatic routing, then attach them on the selected machine.",
          ),
        ),
      );
      return;
    }
    appAtomRegistry.set(draftBalanceAtom(threadId), { auto: true, checking: false });
    void balanceNewChat(threadId, project);
    navigation.goBack();
  };
  const select = (chosen: EnvironmentId) => {
    keepDraftMachine(appAtomRegistry, props.draft.threadId);
    if (chosen !== environmentId) {
      // The same project on the other machine, matched by title as apps/mobile falls back to.
      const match = allProjects.find(
        (entry) => entry.environmentId === chosen && entry.title === project?.title,
      );
      // A base picked for a new worktree goes along; one the destination lacks falls back below.
      const base =
        match !== undefined && match.workspaceRoot !== "" && workspaceMode === "worktree"
          ? props.draft.baseBranch
          : null;
      moveNewChatContent(props.draft.threadId, environmentId, chosen, match?.id ?? null);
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
        selected={!auto && target.environmentId === environmentId}
        onPress={() => select(target.environmentId)}
      />
    ));
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar title={{ text: m(msg("Environment")) }} />
      <ScrollPage paddingTop={16} paddingBottom={24} paddingHorizontal={16}>
        {offersAuto ? (
          <View key="auto" layout={{ paddingBottom: 20 }}>
            <GroupedSection>
              <GroupedRow
                icon="point.3.connected.trianglepath.dotted"
                title={m(msg("Auto balance"))}
                subtitle={
                  balance.checking ? m(msg("Checking machines…")) : m(msg("Least busy machine"))
                }
                subtitleLines={1}
                accessory={
                  auto ? <Icon name="checkmark" size={16} color={theme.foreground} /> : undefined
                }
                onPress={chooseAuto}
              />
            </GroupedSection>
          </View>
        ) : null}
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
