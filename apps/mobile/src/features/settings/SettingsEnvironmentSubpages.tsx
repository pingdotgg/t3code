import { useAtomValue } from "@effect/atom-react";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import type { EnvironmentPresentation } from "@t3tools/client-runtime/connection";
import { linkedEnvironmentsUnavailable } from "@t3tools/client-runtime/link-request";
import { AuthAccessReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { T, useGT, useMessages } from "gt-react-native";
import type { ReactNode } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { appAtomRegistry } from "../../state/atom-registry";
import { useEnvironmentServerConfig } from "../../state/entities";
import { linkDraftAtom } from "../../state/linkDraft";
import { environmentPresentations } from "../../state/presentation";
import { useEnvironmentScope } from "../../state/session";
import { useConnectionDiagnosis } from "../connection/ConnectionDiagnosisDetails";
import { LinkedEnvironmentsList } from "../connection/LinkedEnvironmentsList";
import { PullRequestRoutingSettings } from "../connection/PullRequestRoutingSettings";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { useEnvironmentActions } from "./environmentActions";

type EnvironmentProps = StaticScreenProps<{ readonly environmentId: EnvironmentId }>;

function Page(props: { readonly title: string; readonly children: ReactNode }) {
  const insets = useSafeAreaInsets();
  return (
    <SettingsScreen title={props.title}>
      <ScreenScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {props.children}
      </ScreenScrollView>
    </SettingsScreen>
  );
}

/** Which machines this device lets share pull request data and source control access. */
export function SettingsPullRequestRoutingRouteScreen() {
  const gt = useGT();
  return (
    <Page title={gt`Pull request routing`}>
      <PullRequestRoutingSettings />
    </Page>
  );
}

/** The machines an environment's agents can work on. */
export function SettingsLinkedEnvironmentsRouteScreen({ route }: EnvironmentProps) {
  const gt = useGT();
  const navigation = useNavigation();
  const { environmentId } = route.params;
  const presentation = useAtomValue(environmentPresentations.presentationAtom(environmentId));
  const unavailable = linkedEnvironmentsUnavailable(
    {
      saved: presentation !== null,
      connected: presentation?.connection.phase === "connected",
      canRead: useEnvironmentScope(environmentId, AuthAccessReadScope),
      config: useEnvironmentServerConfig(environmentId),
    },
    useMessages(),
  );
  if (presentation === null || unavailable !== null) {
    return (
      <Page title={gt`Linked environments`}>
        <Text className="px-2 text-base text-foreground-muted">{unavailable}</Text>
      </Page>
    );
  }
  return (
    <SettingsScreen title={gt`Linked environments`}>
      <LinkedEnvironmentsList
        environmentId={environmentId}
        environmentLabel={presentation.entry.target.label}
        onLink={(draft) => {
          if (draft !== null) appAtomRegistry.set(linkDraftAtom(environmentId), draft);
          navigation.navigate("SettingsLinkEnvironment", { environmentId });
        }}
      />
    </SettingsScreen>
  );
}

/** Why an environment can't connect: how far it got, what to try, and the facts to send along. */
export function SettingsEnvironmentDiagnosisRouteScreen({ route }: EnvironmentProps) {
  const gt = useGT();
  const presentation = useAtomValue(
    environmentPresentations.presentationAtom(route.params.environmentId),
  );
  return (
    <Page
      title={
        presentation?.connection.expectedOffline ? gt`Connection details` : gt`What went wrong`
      }
    >
      {presentation === null ? (
        <Text className="px-2 text-base text-foreground-muted">
          <T>This environment is no longer saved on this device.</T>
        </Text>
      ) : (
        <Diagnosis presentation={presentation} />
      )}
    </Page>
  );
}

const NoFailure = () => (
  <Text className="px-2 text-base text-foreground-muted">
    <T>Nothing is wrong with this connection now.</T>
  </Text>
);

const HOP_ICONS = {
  ok: "checkmark.circle",
  failed: "xmark.circle",
  unchecked: "minus",
} as const;

function Diagnosis({ presentation }: { readonly presentation: EnvironmentPresentation }) {
  const gt = useGT();
  const run = useEnvironmentActions();
  const { environmentId, label } = presentation.entry.target;
  const { diagnosis } = useConnectionDiagnosis(environmentId, presentation);
  if (diagnosis === null) return <NoFailure />;
  const { moreInfoUrl } = diagnosis;
  return (
    <>
      <Text className="px-2 text-xl font-t3-bold text-foreground">{diagnosis.headline}</Text>
      <SettingsSection separated>
        {diagnosis.hops.map((hop) => (
          <ListRowLayout
            key={hop.hop}
            icon={HOP_ICONS[hop.result]}
            label={hop.label}
            detail={
              hop.result === "failed"
                ? gt({ context: "a connection step" })`Failed`
                : hop.result === "unchecked"
                  ? gt`Not checked`
                  : gt({ context: "a connection step" })`Works`
            }
            detailTone={hop.result === "failed" ? "danger" : "muted"}
          />
        ))}
      </SettingsSection>
      <SettingsSection title={gt`What to try`}>
        <View className="gap-1 p-4">
          {diagnosis.steps.map((step, index) => (
            <Text key={step} className="text-base text-foreground">
              {`${index + 1}. ${step}`}
            </Text>
          ))}
        </View>
      </SettingsSection>
      <SettingsSection title={gt({ context: "facts about a failed connection" })`Details`}>
        <Text selectable className="p-4 text-sm text-foreground-muted">
          {diagnosis.facts.map(([name, value]) => `${name}: ${value}`).join("\n")}
        </Text>
      </SettingsSection>
      <SettingsSection separated>
        <ListActionRow
          icon="arrow.clockwise"
          label={gt`Try now`}
          onPress={() => run("reconnect", environmentId)}
        />
        <ListActionRow
          icon="doc.on.doc"
          label={gt`Copy diagnostics`}
          onPress={() => run("copy-diagnostics", environmentId, { diagnosis, label })}
        />
        {moreInfoUrl === null ? null : (
          <ListActionRow
            icon="safari"
            label={gt`More info`}
            onPress={() => void tryOpenExternalUrl(moreInfoUrl)}
          />
        )}
      </SettingsSection>
    </>
  );
}
