import { useAtomValue } from "@effect/atom-react";
import type { StaticScreenProps } from "@react-navigation/native";
import {
  hasIssueTrackerTeams,
  issueTrackerBindings,
  issueTrackerSummary,
} from "@t3tools/client-runtime/state/issue-trackers";
import {
  sourceControlClients,
  sourceControlProviderName,
} from "@t3tools/client-runtime/source-control-clients";
import {
  hasSourceControlHostSettings,
  sourceControlDefinitionOn,
  sourceControlItemStatus,
} from "@t3tools/client-runtime/source-control-hosts";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import type { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import { T, useGT, useMessages } from "gt-react-native";
import { type ReactNode, useState } from "react";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { useEnvironments } from "../../state/environments";
import { issueTrackerEnvironment } from "../../state/issueTrackers";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentsWithScope } from "../../state/session";
import { sourceControlEnvironment } from "../../state/sourceControl";
import { MatrixListRow } from "./components/EnvironmentMatrix";
import { IssueTrackerAccounts, IssueTrackerOverview } from "./components/IssueTrackerList";
import {
  IssueTrackerCredentialForm,
  IssueTrackerProjectRows,
} from "./components/IssueTrackerSection";
import { SourceControlAccountSections } from "./components/SourceControlAccounts";
import {
  SourceControlCredentialSheet,
  SourceControlCredentialsSection,
} from "./components/SourceControlCredentials";
import { SourceControlHostSections } from "./components/SourceControlProviderList";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { AppSignInRow } from "./components/SourceControlSignInSection";
import { type SettingsTarget, useSettingsEnvironmentFilter } from "./settings-environment-filter";

/** The environment a detail page edits, once it is connected, and whether this session may. */
function useDetailEnvironment(environmentId: EnvironmentId) {
  const { environments } = useEnvironments();
  const environment = environments.find(
    (entry): entry is SettingsTarget =>
      entry.environmentId === environmentId &&
      entry.connection.phase === "connected" &&
      entry.serverConfig !== null,
  );
  const writable = useEnvironmentsWithScope(
    environment ? [environment] : [],
    AuthSettingsWriteScope,
  );
  return { environment, canWrite: writable.has(environmentId) };
}

function DetailPage(props: { readonly title: string; readonly children: ReactNode }) {
  const insets = useSafeAreaInsets();
  return (
    <SettingsScreen title={props.title}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {props.children}
      </ScrollView>
    </SettingsScreen>
  );
}

const Unavailable = () => (
  <Text className="px-2 text-base text-foreground-muted">
    <T>Connect this environment to change its settings.</T>
  </Text>
);

/** One forge on one environment: how it is doing, its credentials and its logins. */
function SourceControlProviderSettings(props: {
  readonly environmentId: EnvironmentId;
  readonly kind: SourceControlProviderKind;
}) {
  const gt = useGT();
  const messages = useMessages();
  const { environmentId, kind } = props;
  const { environment, canWrite } = useDetailEnvironment(environmentId);
  const definition = environment
    ? sourceControlDefinitionOn(kind, environment.serverConfig.environment)
    : sourceControlClients.find(kind);
  const discovery = useEnvironmentQuery(
    sourceControlEnvironment.discovery({ environmentId, input: {} }),
  );
  const canUpdate = useAtomValue(serverEnvironment.updateSettings.permissionAtom(environmentId));
  const item = discovery.data?.sourceControlProviders.find((entry) => entry.kind === kind);
  const credentials = definition?.credentials;
  const appSignIn = item?.appSignIn === true ? credentials?.appSignIn : undefined;
  const disabled = !canWrite || !canUpdate;
  const policy = environment?.serverConfig.managedPolicy;
  const status =
    item && environment
      ? sourceControlItemStatus(item, environment.serverConfig.settings, messages)
      : undefined;
  // Keeps the environment it opened with, so a dropped connection keeps what was typed.
  const [form, setForm] = useState<{
    readonly credentialId: string | null;
    readonly environment: SettingsTarget;
  } | null>(null);
  const sheet =
    form === null || !(credentials ?? definition?.settings) || !definition ? null : (
      <SourceControlCredentialSheet
        key={`credential:${form.credentialId ?? "add"}`}
        environment={environment ?? form.environment}
        definition={definition}
        credentialId={form.credentialId}
        onSaved={discovery.refresh}
        onClose={() => setForm(null)}
      />
    );
  if (!environment || !definition) {
    return (
      <>
        <Unavailable key="unavailable" />
        {sheet}
      </>
    );
  }
  return (
    <>
      {status === undefined ? null : status.details === null ? (
        <Text className="px-2 text-sm text-foreground-muted">{status.line}</Text>
      ) : (
        <SettingsSection>
          <MatrixListRow
            oneLine
            title={status.line}
            chevron
            onPress={() => Dialog.alert(sourceControlProviderName(kind), status.details ?? "")}
          />
        </SettingsSection>
      )}
      {appSignIn ? (
        <SettingsSection
          title={gt({ context: "settings section title" })`Sign in`}
          footer={gt`A far higher API rate limit than a personal token or CLI login.`}
        >
          <AppSignInRow
            environment={environment}
            label={appSignIn.appName}
            definition={definition}
            appSignIn={appSignIn}
            disabled={disabled}
          />
        </SettingsSection>
      ) : null}
      {credentials || definition.settings ? (
        <SourceControlCredentialsSection
          environment={environment}
          definition={definition}
          title={
            !credentials
              ? gt`Credentials`
              : appSignIn
                ? gt`Or use your own credentials`
                : gt`Tokens`
          }
          disabled={disabled}
          onOpen={(credentialId) => setForm({ credentialId, environment })}
        />
      ) : null}
      {credentials && item?.status === "available" ? (
        <SourceControlAccountSections
          environment={environment}
          definition={definition}
          credentials={credentials}
          auth={item.auth}
          scanning={discovery.isPending}
          managed={
            isManagedSettingPath(policy, "sourceControlHosts")
              ? gt`Managed by ${{ organization: policy?.organization }}.`
              : undefined
          }
          disabled={disabled}
          onScan={discovery.refresh}
        />
      ) : null}
      {sheet}
    </>
  );
}

/** One forge for everything the Settings filter selects. */
export function SettingsSourceControlHostRouteScreen({
  route,
}: StaticScreenProps<{ readonly kind: SourceControlProviderKind }>) {
  const { kind } = route.params;
  const { selectedTargets } = useSettingsEnvironmentFilter();
  const [first, ...others] = selectedTargets;
  // Stays while its connection drops, which leaves nothing selected, so an open form keeps its text.
  const [only, setOnly] = useState(first?.environmentId);
  const next = others.length === 0 ? first?.environmentId : undefined;
  if (first !== undefined && next !== only) setOnly(next);
  const settingsOf = hasSourceControlHostSettings(kind) ? only : undefined;
  return (
    <DetailPage title={sourceControlProviderName(kind)}>
      {first !== undefined ? (
        <SourceControlHostSections kind={kind} environments={selectedTargets} />
      ) : settingsOf === undefined ? (
        <Unavailable />
      ) : null}
      {settingsOf === undefined ? null : (
        <SourceControlProviderSettings key={settingsOf} environmentId={settingsOf} kind={kind} />
      )}
    </DetailPage>
  );
}

export function SettingsSourceControlProviderRouteScreen({
  route,
}: StaticScreenProps<{
  readonly environmentId: EnvironmentId;
  readonly kind: SourceControlProviderKind;
}>) {
  const { environmentId, kind } = route.params;
  return (
    <DetailPage title={sourceControlProviderName(kind)}>
      <SourceControlProviderSettings environmentId={environmentId} kind={kind} />
    </DetailPage>
  );
}

type IssueTrackerParams = {
  readonly environmentId: EnvironmentId;
  readonly tracker: string;
  readonly accountId?: string | undefined;
};

/** One tracker account on one environment: its credential and the projects that read it. */
function IssueTrackerSettings(props: IssueTrackerParams) {
  const gt = useGT();
  const messages = useMessages();
  const { environmentId, accountId } = props;
  const { environment, canWrite } = useDetailEnvironment(environmentId);
  const query = useEnvironmentQuery(
    issueTrackerEnvironment.connections({ environmentId, input: {} }),
  );
  const canEdit = useAtomValue(issueTrackerEnvironment.connect.permissionAtom(environmentId));
  const tracker = [...(query.data?.trackers ?? []), ...(query.data?.accounts ?? [])].find(
    (entry) => entry.tracker === props.tracker && entry.accountId === accountId,
  );
  const added =
    accountId === undefined
      ? (query.data?.accounts ?? []).filter((account) => account.tracker === props.tracker)
      : [];
  const disabled = !canWrite || !canEdit;
  const usable = tracker?.connected === true && tracker.account !== null;
  const canAddAccount =
    tracker !== undefined &&
    accountId === undefined &&
    (tracker.connected || added.length > 0) &&
    environment?.serverConfig.environment.capabilities.issueTrackerAccounts === true;
  if (!environment || !tracker) return <Unavailable />;
  const environments = [
    {
      environmentId,
      label: environment.label,
      machine: resolveEnvironmentMachineKind(environment.serverConfig),
      online: true,
    },
  ];
  return (
    <>
      <Text selectable className="px-2 text-sm text-foreground-muted">
        {issueTrackerSummary(tracker, issueTrackerBindings(query.data), messages)}
      </Text>
      <SettingsSection title={tracker.credential.label}>
        <IssueTrackerCredentialForm
          environments={environments}
          tracker={tracker}
          disabled={disabled}
        />
      </SettingsSection>
      {usable && hasIssueTrackerTeams(tracker, issueTrackerBindings(query.data)) ? (
        <SettingsSection
          title={gt`Projects`}
          footer={gt`Pick one or more ${{ tracker: tracker.displayName }} ${{ scope: tracker.scopeNoun }}s for each project. Their issues list beside the repository's own, and agents file new issues in the first one unless asked for another.`}
        >
          <IssueTrackerProjectRows
            environmentId={environmentId}
            tracker={tracker}
            bindings={issueTrackerBindings(query.data)}
            refreshing={query.isPending}
            refreshFailed={query.error !== null}
            disabled={disabled}
          />
        </SettingsSection>
      ) : null}
      <IssueTrackerAccounts environmentId={environmentId} accounts={added} />
      {canAddAccount ? (
        <SettingsSection
          title={gt`Another account`}
          footer={gt`Connect a second ${{ tracker: tracker.displayName }} workspace or user.`}
        >
          <IssueTrackerCredentialForm
            environments={environments}
            tracker={tracker}
            disabled={disabled}
            addAccount
          />
        </SettingsSection>
      ) : null}
    </>
  );
}

/** One tracker for everything the Settings filter selects. */
export function SettingsIssueTrackerOverviewRouteScreen({
  route,
}: StaticScreenProps<{ readonly tracker: string; readonly name: string }>) {
  const { tracker, name } = route.params;
  const { selectedTargets } = useSettingsEnvironmentFilter();
  const [only, ...others] = selectedTargets;
  return (
    <DetailPage title={name}>
      {only === undefined ? (
        <Unavailable />
      ) : others.length === 0 ? (
        <IssueTrackerSettings
          key={only.environmentId}
          environmentId={only.environmentId}
          tracker={tracker}
        />
      ) : (
        <IssueTrackerOverview tracker={tracker} environments={selectedTargets} />
      )}
    </DetailPage>
  );
}

export function SettingsIssueTrackerRouteScreen({ route }: StaticScreenProps<IssueTrackerParams>) {
  const gt = useGT();
  const { environmentId, tracker } = route.params;
  const query = useEnvironmentQuery(
    issueTrackerEnvironment.connections({ environmentId, input: {} }),
  );
  const name = query.data?.trackers.find((entry) => entry.tracker === tracker)?.displayName;
  return (
    <DetailPage title={name ?? gt`Issue tracker`}>
      <IssueTrackerSettings {...route.params} />
    </DetailPage>
  );
}
