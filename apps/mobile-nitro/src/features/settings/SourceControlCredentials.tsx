import {
  type SecretSettingDraft,
  settingSecretSources,
} from "@t3tools/client-runtime/secret-request";
import {
  type SourceControlDefinition,
  sourceControlClients,
} from "@t3tools/client-runtime/source-control-clients";
import {
  credentialDraft,
  credentialSummary,
  hostTokenCredential,
  isCredentialSet,
  offeredCredentialDraft,
  settleCredential,
  type SourceControlCredential,
  sourceControlCredentials,
} from "@t3tools/client-runtime/source-control-credentials";

import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { isSecretReference } from "@t3tools/contracts/settingsSecretValue";
import { useAtomValue } from "@effect/atom-react";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";
import { useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { openUrl } from "../../platform/native.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { commandError } from "../../state/forge.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { sourceControlEnvironment } from "../../state/sourceControl.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { confirmAlert, dismissKeyboard } from "../../ui/uikit.ts";
import { ActionRow, FieldRow, Note, SettingsPage } from "./controls.tsx";
import { MatrixListRow } from "./EnvironmentMatrix.tsx";
import { type SettingsTarget, settingsTargetsAtom } from "./EnvironmentPicker.tsx";
import { secretValueSections } from "./ProviderSecretScreens.tsx";
import { useGuardedDraft } from "./useGuardedDraft.ts";
import { queueSettingsSave } from "./settingsWrites.ts";

const EMPTY_DRAFT: SecretSettingDraft = { sourceId: null, text: "" };

/** A forge's saved tokens, or the fields it names, each opening its own form. */
export function SourceControlCredentialsSection(props: {
  readonly environment: SettingsTarget;
  readonly definition: SourceControlDefinition;
  readonly title: string;
  readonly disabled: boolean;
}) {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const { definition } = props;
  const { environmentId, serverConfig } = props.environment;
  const { settings } = serverConfig;
  const { credentials } = definition;
  const open = (credentialId: string | null) =>
    navigation.push("SourceControlCredential", {
      environmentId,
      kind: definition.kind,
      credentialId,
    });
  return (
    <GroupedSection
      title={props.title}
      separated
      {...(credentials
        ? {
            footer: m(
              msg`Used before ${{ envVar: credentials.tokenEnvVar }} and the ${{ cliName: credentials.cliName }} login.`,
            ),
          }
        : {})}
    >
      {sourceControlCredentials(settings, definition, m).map((credential) => (
        <MatrixListRow
          key={credential.id}
          oneLine
          title={credentials ? credential.id : credential.label}
          value={credentialSummary(credential, settings.secretProviders, m)}
          chevron
          disabled={props.disabled}
          onPress={() => open(credential.id)}
        />
      ))}
      {credentials ? (
        <ActionRow
          icon="plus"
          title={m(msg("Add token"))}
          disabled={props.disabled}
          onPress={() => open(null)}
        />
      ) : null}
    </GroupedSection>
  );
}

/** Where one credential comes from and its value. A stored secret is never shown. */
export function SourceControlCredentialScreen() {
  const params = useRoute().params as SettingsRoutes["SourceControlCredential"];
  const m = useMessages();
  const definition = sourceControlClients.find(params.kind);
  const current = useAtomValue(settingsTargetsAtom).find(
    ({ environmentId }) => environmentId === params.environmentId,
  );
  // Keeps the form, and what was typed into it, while the connection drops.
  const [environment, setEnvironment] = useState(current);
  if (current !== undefined && current !== environment) setEnvironment(current);
  return definition === undefined || environment === undefined ? (
    <SettingsPage>
      <Note>{m(msg("Connect this environment to change its settings."))}</Note>
    </SettingsPage>
  ) : (
    <CredentialForm
      environment={environment}
      definition={definition}
      credentialId={params.credentialId}
    />
  );
}

function CredentialForm(props: {
  readonly environment: SettingsTarget;
  readonly definition: SourceControlDefinition;
  readonly credentialId: string | null;
}) {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const { environment, definition, credentialId } = props;
  const { environmentId, serverConfig } = environment;
  const { settings } = serverConfig;
  const { credentials, kind } = definition;
  const adding = credentialId === null;
  const credentialFor = (host: string): SourceControlCredential =>
    sourceControlCredentials(settings, definition, m).find(({ id }) => id === credentialId) ??
    hostTokenCredential(settings, definition, credentialId ?? host, m);
  // A token for another host never starts on the public host's reference.
  const [opened] = useState(() => (adding ? EMPTY_DRAFT : credentialDraft(credentialFor(""))));
  const {
    draft: form,
    setDraft: setForm,
    leave,
  } = useGuardedDraft({
    key: `credential:${environmentId}:${kind}:${credentialId ?? ""}`,
    initial: { host: "", value: opened },
    changed: ({ host, value }) =>
      host !== "" || value.text !== opened.text || value.sourceId !== opened.sourceId,
    reopen: () => navigation.push("SourceControlCredential", { environmentId, kind, credentialId }),
  });
  const target = form.host.trim().toLowerCase() || (definition.publicHost ?? "");
  const credential = credentialFor(target);
  const [problem, setProblem] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  // An existing reference stays editable; picking a secret provider is not offered here.
  const { saved } = credential;
  const sources = isSecretReference(saved)
    ? settingSecretSources(serverConfig, saved, m).filter(({ id }) => id === saved.provider)
    : [];
  const draft = offeredCredentialDraft(form.value, sources);
  const send = async (patchOf: ReturnType<SourceControlCredential["patch"]>) => {
    setBusy(true);
    setProblem(undefined);
    const result = await queueSettingsSave(
      environmentId,
      (latest) => patchOf(latest ?? settings),
      (patch) =>
        runAtomCommand(
          appAtomRegistry,
          serverEnvironment.updateSettings,
          { environmentId, input: { patch } },
          { reportFailure: false },
        ),
    );
    setBusy(false);
    if (result._tag !== "Success") {
      setProblem(commandError(result) ?? m(msg("The settings could not be saved.")));
      return;
    }
    appAtomRegistry.refresh(sourceControlEnvironment.discovery({ environmentId, input: {} }));
    leave();
  };
  const save = () => {
    dismissKeyboard();
    if (busy) return;
    if (adding && target === "") {
      setProblem(m(msg("Enter a host.")));
      return;
    }
    // An edit whose source went away is not "nothing typed": Save must not close the form over it.
    const lostEdit = form.value !== opened && draft !== form.value;
    const settled = settleCredential(credential, draft, sources, adding || lostEdit, m);
    if ("problem" in settled) setProblem(settled.problem);
    else if (settled.patch === null) leave();
    else void send(settled.patch);
  };
  const remove = async () => {
    const confirmed = await confirmAlert({
      title: m(
        msg`Remove ${{ credential: credential.label }} from ${{ environment: environment.label }}?`,
      ),
      message: m(msg("To use it again, you have to enter it again.")),
      confirmTitle: m(msg({ context: "verb, removes a saved token" })`Remove`),
      destructive: true,
    });
    if (confirmed) void send(credential.patch(""));
  };
  // GitHub's access text is translated; other forges write their own.
  const access =
    kind === "github"
      ? m(msg("read and write access to pull requests and contents"))
      : credentials?.tokenAccess;
  const removable = !adding && isCredentialSet(credential);
  return (
    <View layout={{ flex: 1 }}>
      <NavigationBar
        itemStyle="standard"
        title={{ text: adding ? m(msg("Add token")) : credential.label }}
        confirm={{
          label: m(msg("Save")),
          busyLabel: busy ? m(msg("Saving…")) : undefined,
          onPress: save,
        }}
      />
      <SettingsPage lazy>
        {adding ? (
          <GroupedSection key="host">
            <FieldRow
              label={m(msg({ context: "source control host name field" })`Host`)}
              defaultValue={form.host}
              placeholder={definition.publicHost ?? "git.example.com"}
              verbatim
              disabled={busy}
              onChange={(host) => {
                setForm((now) => ({ ...now, host }));
                setProblem(undefined);
              }}
            />
          </GroupedSection>
        ) : null}
        {secretValueSections(m, {
          setting: {
            ...credential,
            description:
              access === undefined ? credential.description : m(msg`Give it ${{ access }}.`),
          },
          draft,
          sources,
          problem,
          saving: busy,
          onChange: (value) => {
            setForm((now) => ({ ...now, value }));
            setProblem(undefined);
          },
        })}
        {credentials || removable ? (
          <GroupedSection key="actions" separated>
            {credentials && target !== "" ? (
              <ActionRow
                icon="arrow.up.right"
                title={m(msg("Create a token"))}
                onPress={() => openUrl(credentials.newTokenUrl(credentialId ?? target))}
              />
            ) : null}
            {removable ? (
              <ActionRow
                icon="trash"
                destructive
                title={m(msg({ context: "verb, removes a saved token" })`Remove`)}
                disabled={busy}
                onPress={() => void remove()}
              />
            ) : null}
          </GroupedSection>
        ) : null}
      </SettingsPage>
    </View>
  );
}
