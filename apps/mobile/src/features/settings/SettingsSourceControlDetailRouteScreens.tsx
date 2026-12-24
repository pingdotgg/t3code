import { useAtomValue } from "@effect/atom-react";
import type { StaticScreenProps } from "@react-navigation/native";
import {
  hasIssueTrackerTeams,
  issueTrackerBindings,
  issueTrackerSummary,
} from "@t3tools/client-runtime/state/issue-trackers";
import {
  sourceControlClients,
  sourceControlProviderSummary,
} from "@t3tools/client-runtime/source-control-clients";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import type { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import * as Option from "effect/Option";
import { T, useGT, useMessages } from "gt-react-native";
import { type ReactNode, useState } from "react";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { useEnvironments } from "../../state/environments";
import { issueTrackerEnvironment } from "../../state/issueTrackers";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentsWithScope } from "../../state/session";
import { sourceControlEnvironment } from "../../state/sourceControl";
import {
  IssueTrackerCredentialForm,
  IssueTrackerProjectRows,
} from "./components/IssueTrackerSection";
import { SourceControlAccountSections } from "./components/SourceControlAccounts";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import {
  SourceControlCredentialSheet,
  SourceControlCredentialsSection,
} from "./components/SourceControlCredentials";
import { AppSignInRow } from "./components/SourceControlSignInSection";
import type { SettingsTarget } from "./settings-environment-filter";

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

export function SettingsSourceControlProviderRouteScreen({
  route,
}: StaticScreenProps<{
  readonly environmentId: EnvironmentId;
  readonly kind: SourceControlProviderKind;
}>) {
  const gt = useGT();
  const messages = useMessages();
  const { environmentId, kind } = route.params;
  const { environment, canWrite } = useDetailEnvironment(environmentId);
  const definition = sourceControlClients.find(kind);
  const discovery = useEnvironmentQuery(
    sourceControlEnvironment.discovery({ environmentId, input: {} }),
  );
  const canUpdate = useAtomValue(serverEnvironment.updateSettings.permissionAtom(environmentId));
  const item = discovery.data?.sourceControlProviders.find((entry) => entry.kind === kind);
  const credentials = definition?.credentials;
  const appSignIn = item?.appSignIn === true ? credentials?.appSignIn : undefined;
  const disabled = !canWrite || !canUpdate;
  const policy = environment?.serverConfig.managedPolicy;
  // Keeps the environment it opened with, so a dropped connection keeps what was typed.
  const [form, setForm] = useState<{
    readonly credentialId: string | null;
    readonly environment: SettingsTarget;
  } | null>(null);
  return (
    <>
      <DetailPage
        title={
          definition?.label ??
          gt({ context: "settings page of one source control provider" })`Provider`
        }
      >
        {!environment || !definition ? (
          <Unavailable />
        ) : (
          <>
            {item ? (
              <Text selectable className="px-2 text-sm text-foreground-muted">
                {[Option.getOrNull(item.version), sourceControlProviderSummary(item, messages)]
                  .filter(Boolean)
                  .join(" · ")}
              </Text>
            ) : null}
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
          </>
        )}
      </DetailPage>
      {form === null || !definition ? null : (
        <SourceControlCredentialSheet
          key={form.credentialId ?? "add"}
          environment={environment ?? form.environment}
          definition={definition}
          credentialId={form.credentialId}
          onSaved={discovery.refresh}
          onClose={() => setForm(null)}
        />
      )}
    </>
  );
}

export function SettingsIssueTrackerRouteScreen({
  route,
}: StaticScreenProps<{
  readonly environmentId: EnvironmentId;
  readonly tracker: string;
  readonly accountId?: string;
}>) {
  const gt = useGT();
  const messages = useMessages();
  const { environmentId } = route.params;
  const { environment, canWrite } = useDetailEnvironment(environmentId);
  const query = useEnvironmentQuery(
    issueTrackerEnvironment.connections({ environmentId, input: {} }),
  );
  const canEdit = useAtomValue(issueTrackerEnvironment.connect.permissionAtom(environmentId));
  const tracker = [...(query.data?.trackers ?? []), ...(query.data?.accounts ?? [])].find(
    (entry) => entry.tracker === route.params.tracker && entry.accountId === route.params.accountId,
  );
  const disabled = !canWrite || !canEdit;
  const usable = tracker?.connected === true && tracker.account !== null;
  const canAddAccount =
    tracker !== undefined &&
    route.params.accountId === undefined &&
    (tracker.connected ||
      (query.data?.accounts ?? []).some((account) => account.tracker === tracker.tracker)) &&
    environment?.serverConfig.environment.capabilities.issueTrackerAccounts === true;
  return (
    <DetailPage title={tracker?.displayName ?? gt`Issue tracker`}>
      {!environment || !tracker ? (
        <Unavailable />
      ) : (
        <>
          <Text selectable className="px-2 text-sm text-foreground-muted">
            {issueTrackerSummary(tracker, issueTrackerBindings(query.data), messages)}
          </Text>
          <SettingsSection title={tracker.credential.label}>
            <IssueTrackerCredentialForm
              environmentId={environmentId}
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
          {canAddAccount ? (
            <SettingsSection
              title={gt`Another account`}
              footer={gt`Connect a second ${{ tracker: tracker.displayName }} workspace or user.`}
            >
              <IssueTrackerCredentialForm
                environmentId={environmentId}
                tracker={tracker}
                disabled={disabled}
                addAccount
              />
            </SettingsSection>
          ) : null}
        </>
      )}
    </DetailPage>
  );
}
