import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import {
  KIN_PROJECT_LEAD,
  kinProjectLeadChoices,
  kinProjectPageView,
} from "@t3tools/client-runtime/kin/kinWorkClients";
import { kinPeoplePickerChoices } from "@t3tools/client-runtime/kin/kinWorkList";
import { kinWorkSend, type KinWorkFormProblem } from "@t3tools/client-runtime/kin/kinWorkForms";
import { EnvironmentId, KinOrgId, KinRecordKey, type KinPersonId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { useState } from "react";
import { View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppBar } from "../../components/ui/AppBar";
import { KinLoadFailed } from "./components/KinLoadFailed";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { useNowMinuteMs } from "../../lib/clock";
import { useAtomCommand } from "../../state/use-atom-command";
import { KinMissingLink, KinWorkProblemNotice } from "./components/KinWorkPieces";
import { KinPeoplePicker } from "./components/KinPeoplePicker";
import { kinClient } from "./state/kinClient";
import { kinHostConnected } from "./state/useKinHost";
import { useKinProjectPage, useKinWorkDirectory, type KinWorkTarget } from "./state/useKinWork";

export type KinProjectLeadParams = {
  readonly environmentId: string;
  readonly orgId: string;
  readonly project: string;
};

const decodeEnvironmentId = Schema.decodeUnknownOption(EnvironmentId);
const decodeOrgId = Schema.decodeUnknownOption(KinOrgId);
const decodeKey = Schema.decodeUnknownOption(KinRecordKey);

/** The owner picks who leads a project; the host applies it on the lead's next request. */
export function KinProjectLeadScreen({ route }: StaticScreenProps<KinProjectLeadParams>) {
  const navigation = useNavigation();
  const environmentId = Option.getOrNull(decodeEnvironmentId(route.params.environmentId));
  const orgId = Option.getOrNull(decodeOrgId(route.params.orgId));
  const key = Option.getOrNull(decodeKey(route.params.project));
  return (
    <View collapsable={false} className="flex-1 bg-screen">
      <AppBar title={KIN_PROJECT_LEAD.title} onClose={() => navigation.goBack()} />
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
            <KinProjectLeadChoices environmentId={environmentId} orgId={orgId} projectKey={key} />
          )}
        </ScreenScrollView>
      </ScreenContent>
    </View>
  );
}

function KinProjectLeadChoices(props: KinWorkTarget & { readonly projectKey: KinRecordKey }) {
  const navigation = useNavigation();
  const { environmentId, orgId } = props;
  const target = { environmentId, orgId };
  const { state, refresh } = useKinProjectPage(target, props.projectKey);
  const directory = useKinWorkDirectory(target, true);
  const update = useAtomCommand(kinClient.workProjectUpdate, { reportFailure: false });
  const now = new Date(useNowMinuteMs());
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<KinWorkFormProblem | null>(null);
  const [picked, setPicked] = useState<KinPersonId | null>(null);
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
  const choose = async (personId: KinPersonId) => {
    if (busy || personId === view.lead.personId) return;
    setBusy(true);
    setProblem(null);
    const outcome = await kinWorkSend({
      online: () => kinHostConnected(environmentId),
      send: () =>
        update({
          environmentId,
          input: { orgId, key: view.key, rev: view.rev, owner: { _tag: "person", personId } },
        }),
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
      <Text textRole="footnote" className="px-2 text-foreground-muted">
        {KIN_PROJECT_LEAD.detail}
      </Text>
      <KinPeoplePicker
        choices={kinPeoplePickerChoices(
          kinProjectLeadChoices(directory.people).map((choice) => ({
            who: { _tag: "person", personId: choice.personId },
            name: choice.name,
          })),
          view.lead.personId === null ? null : { _tag: "person", personId: view.lead.personId },
        )}
        me={directory.names.me}
        agentLine={null}
        currentLine={KIN_PROJECT_LEAD.leads}
        picked={[`person:${picked ?? view.lead.personId ?? ""}`]}
        disabled={busy}
        onPress={(row) => {
          if (row.principal._tag === "person") setPicked(row.principal.personId);
        }}
      />
      <Text textRole="footnote" className="px-2 text-foreground-muted">
        {KIN_PROJECT_LEAD.pick}
      </Text>
      <Button
        tone="primary"
        label={KIN_PROJECT_LEAD.save}
        loading={busy}
        disabled={busy || picked === null || picked === view.lead.personId}
        onPress={() => {
          if (picked !== null) void choose(picked);
        }}
      />
    </>
  );
}
