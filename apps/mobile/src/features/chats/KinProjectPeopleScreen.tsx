import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { kinWorkPrincipalKey, type KinWorkNames } from "@t3tools/client-runtime/kin/kinWork";
import { kinPeoplePickerChoices } from "@t3tools/client-runtime/kin/kinWorkList";
import {
  KIN_PROJECT_LEAD,
  KIN_PROJECT_PEOPLE,
  KIN_PROJECTS,
  kinProjectPageView,
  kinProjectPeopleChoices,
  kinProjectPeopleFold,
  type KinProjectPageView,
} from "@t3tools/client-runtime/kin/kinWorkClients";
import { kinWorkSend, type KinWorkFormProblem } from "@t3tools/client-runtime/kin/kinWorkForms";
import {
  EnvironmentId,
  KinOrgId,
  KinRecordKey,
  type KinPerson,
  type KinWorkPrincipal,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { useState } from "react";
import { View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppBar } from "../../components/ui/AppBar";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { IconButton } from "../../components/ui/IconButton";
import { confirm } from "../../components/ui/Dialog";
import { ListRow } from "../../components/ui/ListRow";
import { ListSection } from "../../components/ui/ListSection";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { useNowMinuteMs } from "../../lib/clock";
import { useAtomCommand } from "../../state/use-atom-command";
import { KinAvatar } from "./components/KinAvatar";
import { KinLoadFailed } from "./components/KinLoadFailed";
import { KinPeoplePicker } from "./components/KinPeoplePicker";
import { KinMissingLink, KinWorkProblemNotice } from "./components/KinWorkPieces";
import { kinClient } from "./state/kinClient";
import { kinHostConnected } from "./state/useKinHost";
import { useKinProjectPage, useKinWorkDirectory, type KinWorkTarget } from "./state/useKinWork";

export type KinProjectPeopleParams = {
  readonly environmentId: string;
  readonly orgId: string;
  readonly project: string;
};

const decodeEnvironmentId = Schema.decodeUnknownOption(EnvironmentId);
const decodeOrgId = Schema.decodeUnknownOption(KinOrgId);
const decodeKey = Schema.decodeUnknownOption(KinRecordKey);

/**
 * Who is on a project, as its page shows them; the owner, a co-owner and its lead put people and
 * agents on it and take them off (the host's `can.people`).
 */
export function KinProjectPeopleSection(
  props: KinWorkTarget & {
    readonly view: KinProjectPageView;
    /** How many show before "Show N more people". */
    readonly shown: number;
    /** Opens the lead picker from the lead's row; null for whoever can't change it. */
    readonly onChangeLead: (() => void) | null;
    readonly onAdd: () => void;
    readonly onChanged: () => void;
  },
) {
  const { environmentId, orgId, view } = props;
  const send = useAtomCommand(kinClient.workProjectPeople, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  const [allShown, setAllShown] = useState(false);
  const [problem, setProblem] = useState<KinWorkFormProblem | null>(null);
  const changes = view.changesPeople && view.closed === null;
  if (view.people.length === 0 && !changes) return null;
  const fold = kinProjectPeopleFold(view.people, props.shown, allShown);
  const remove = async (who: KinWorkPrincipal) => {
    if (busy) return;
    setBusy(true);
    setProblem(null);
    const outcome = await kinWorkSend({
      online: () => kinHostConnected(environmentId),
      send: () => send({ environmentId, input: { orgId, key: view.key, remove: [who] } }),
      noun: "project",
      name: view.name,
      own: view.key,
    });
    setBusy(false);
    if (outcome.ok) props.onChanged();
    else setProblem(outcome.problem);
  };
  return (
    <>
      {problem === null ? null : (
        <KinWorkProblemNotice problem={problem} onDismiss={() => setProblem(null)} />
      )}
      <ListSection
        title={
          view.people.length === 0
            ? KIN_PROJECTS.people
            : `${KIN_PROJECTS.people} · ${view.people.length.toLocaleString()}`
        }
      >
        {view.people.length === 0 ? (
          <ListRowLayout label={KIN_PROJECT_PEOPLE.none} disabled />
        ) : null}
        {fold.rows.map((row) =>
          row.lead && props.onChangeLead !== null ? (
            <ListRow
              key={row.key}
              leading={<KinAvatar avatar={row.avatar} size="small" />}
              label={row.name}
              description={row.line}
              detail={KIN_PROJECT_LEAD.change}
              disabled={busy}
              onPress={props.onChangeLead}
            />
          ) : (
            <ListRowLayout
              key={row.key}
              leading={<KinAvatar avatar={row.avatar} size="small" />}
              label={row.name}
              description={row.line}
              accessory={
                changes && row.member ? (
                  <IconButton
                    icon="xmark"
                    accessibilityLabel={KIN_PROJECT_PEOPLE.remove(row.name)}
                    disabled={busy}
                    onPress={() =>
                      confirm({
                        title: KIN_PROJECT_PEOPLE.removeAsk(row.name),
                        message: KIN_PROJECT_PEOPLE.removeDetail,
                        confirmText: KIN_PROJECT_PEOPLE.remove(row.name),
                        cancelText: KIN_PROJECT_PEOPLE.cancel,
                        destructive: true,
                        onConfirm: () => void remove(row.who),
                      })
                    }
                  />
                ) : null
              }
            />
          ),
        )}
        {fold.toggle === null ? null : (
          <ListRow
            icon={allShown ? "chevron.up" : "chevron.down"}
            label={fold.toggle}
            onPress={() => setAllShown(!allShown)}
          />
        )}
        {changes ? (
          <ListRow
            icon="plus"
            label={KIN_PROJECT_PEOPLE.add}
            disabled={busy}
            onPress={props.onAdd}
          />
        ) : null}
      </ListSection>
    </>
  );
}

/** Teammates and agents at work to put on a project, ticked in the one people picker. */
export function KinProjectPeoplePicker(props: {
  readonly people: ReadonlyArray<KinPerson> | null;
  readonly names: KinWorkNames;
  readonly on: Parameters<typeof kinProjectPeopleChoices>[0]["on"];
  readonly picked: ReadonlyArray<KinWorkPrincipal>;
  readonly disabled?: boolean;
  readonly onChange: (picked: ReadonlyArray<KinWorkPrincipal>) => void;
  readonly footer?: string;
}) {
  const rows = kinProjectPeopleChoices({
    people: props.people,
    names: props.names,
    on: props.on,
  });
  if (rows.length === 0)
    return (
      <Text textRole="footnote" className="px-4 text-foreground-muted">
        {KIN_PROJECT_PEOPLE.nobodyLeft}
      </Text>
    );
  const picked = props.picked.map(kinWorkPrincipalKey);
  return (
    <View className="gap-2">
      {props.footer === undefined ? null : (
        <Text textRole="footnote" className="px-2 text-foreground-muted">
          {props.footer}
        </Text>
      )}
      <KinPeoplePicker
        several
        choices={kinPeoplePickerChoices(rows)}
        me={props.names.me}
        agentLine={null}
        picked={picked}
        {...(props.disabled === undefined ? {} : { disabled: props.disabled })}
        onPress={(row) =>
          props.onChange(
            picked.includes(row.key)
              ? props.picked.filter((who) => kinWorkPrincipalKey(who) !== row.key)
              : [...props.picked, row.principal],
          )
        }
      />
    </View>
  );
}

/** Puts people and agents on a project: its owner, a co-owner or its lead (`can.people`). */
export function KinProjectPeopleScreen({ route }: StaticScreenProps<KinProjectPeopleParams>) {
  const navigation = useNavigation();
  const environmentId = Option.getOrNull(decodeEnvironmentId(route.params.environmentId));
  const orgId = Option.getOrNull(decodeOrgId(route.params.orgId));
  const key = Option.getOrNull(decodeKey(route.params.project));
  return (
    <View collapsable={false} className="flex-1 bg-screen">
      <AppBar title={KIN_PROJECT_PEOPLE.add} onClose={() => navigation.goBack()} />
      <ScreenContent surface="screen">
        <ScreenScrollView
          className="flex-1"
          contentInsetAdjustmentBehavior="automatic"
          contentContainerStyle={{ padding: 16, paddingBottom: 32, gap: 20 }}
        >
          {environmentId === null || orgId === null || key === null ? (
            <KinMissingLink
              title="This link doesn't name a project"
              kind="project"
              environmentId={environmentId}
              orgId={orgId}
            />
          ) : (
            <KinProjectPeopleAdd environmentId={environmentId} orgId={orgId} projectKey={key} />
          )}
        </ScreenScrollView>
      </ScreenContent>
    </View>
  );
}

function KinProjectPeopleAdd(props: KinWorkTarget & { readonly projectKey: KinRecordKey }) {
  const navigation = useNavigation();
  const { environmentId, orgId } = props;
  const target = { environmentId, orgId };
  const { state, refresh } = useKinProjectPage(target, props.projectKey);
  const directory = useKinWorkDirectory(target, true);
  const send = useAtomCommand(kinClient.workProjectPeople, { reportFailure: false });
  const now = new Date(useNowMinuteMs());
  const [picked, setPicked] = useState<ReadonlyArray<KinWorkPrincipal>>([]);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<KinWorkFormProblem | null>(null);
  if (state._tag !== "ready") {
    return state._tag === "loading" ? (
      <View className="items-center py-12">
        <AppActivityIndicator />
      </View>
    ) : (
      <KinLoadFailed
        title="Couldn't load this project"
        cause={state._tag === "failed" ? state.cause : null}
        onRetry={refresh}
      />
    );
  }
  const view = kinProjectPageView(state.value, directory.names, now);
  const save = async () => {
    if (busy || picked.length === 0) return;
    setBusy(true);
    setProblem(null);
    const outcome = await kinWorkSend({
      online: () => kinHostConnected(environmentId),
      send: () => send({ environmentId, input: { orgId, key: view.key, add: picked } }),
      noun: "project",
      name: view.name,
      own: view.key,
    });
    setBusy(false);
    if (outcome.ok) {
      refresh();
      navigation.goBack();
    } else setProblem(outcome.problem);
  };
  return (
    <>
      {problem === null ? null : (
        <KinWorkProblemNotice problem={problem} onDismiss={() => setProblem(null)} />
      )}
      <KinProjectPeoplePicker
        people={directory.people}
        names={directory.names}
        on={view.people}
        picked={picked}
        disabled={busy || !view.changesPeople}
        onChange={setPicked}
        footer={view.privacy.private ? KIN_PROJECT_PEOPLE.privateDetail : KIN_PROJECT_PEOPLE.detail}
      />
      <Button
        tone="primary"
        label={
          picked.length === 0 ? KIN_PROJECT_PEOPLE.save : KIN_PROJECT_PEOPLE.addCount(picked.length)
        }
        loading={busy}
        disabled={busy || picked.length === 0 || !view.changesPeople}
        onPress={() => void save()}
      />
    </>
  );
}
