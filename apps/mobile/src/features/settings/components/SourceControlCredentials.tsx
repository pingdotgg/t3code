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
import {
  type SecretSettingDraft,
  settingSecretSources,
} from "@t3tools/client-runtime/secret-request";
import type { SourceControlDefinition } from "@t3tools/client-runtime/source-control-clients";

import { isSecretReference } from "@t3tools/contracts/settingsSecretValue";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Keyboard } from "react-native";

import * as Dialog from "../../../components/ui/Dialog";
import { ListActionRow } from "../../../components/ui/ListActionRow";
import { ListInputRow } from "../../../components/ui/ListInputRow";
import { ListSection } from "../../../components/ui/ListSection";
import { Sheet } from "../../../components/ui/Sheet";
import { SheetFormScrollView } from "../../../components/ui/SheetFormScrollView";
import { tryOpenExternalUrl } from "../../../lib/openExternalUrl";
import { serverEnvironment } from "../../../state/server";
import { useAtomCommand } from "../../../state/use-atom-command";
import { SecretValueSections } from "../ProviderSecretSheets";
import type { SettingsTarget } from "../settings-environment-filter";
import { MatrixListRow } from "./EnvironmentMatrix";
import { saveFailure } from "./SourceControlProvidersSection";
import { queueSettingsSave } from "../useSettingsWriter";

const EMPTY_DRAFT: SecretSettingDraft = { sourceId: null, text: "" };

/** A forge's saved tokens, or the fields it names, each opening its own form. */
export function SourceControlCredentialsSection(props: {
  readonly environment: SettingsTarget;
  readonly definition: SourceControlDefinition;
  readonly title: string;
  readonly disabled: boolean;
  /** Null adds a token. */
  readonly onOpen: (credentialId: string | null) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { definition } = props;
  const { settings } = props.environment.serverConfig;
  const { credentials } = definition;
  return (
    <ListSection
      title={props.title}
      separated
      {...(credentials
        ? {
            footer: gt`Used before ${{ envVar: credentials.tokenEnvVar }} and the ${{ cliName: credentials.cliName }} login.`,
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
          onPress={() => props.onOpen(credential.id)}
        />
      ))}
      {credentials ? (
        <ListActionRow
          icon="plus"
          label={gt`Add token`}
          disabled={props.disabled}
          onPress={() => props.onOpen(null)}
        />
      ) : null}
    </ListSection>
  );
}

/** Where one credential comes from and its value. A stored secret is never shown. */
export function SourceControlCredentialSheet(props: {
  readonly environment: SettingsTarget;
  readonly definition: SourceControlDefinition;
  readonly credentialId: string | null;
  readonly onSaved: () => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { environment, definition, credentialId } = props;
  const { environmentId, serverConfig } = environment;
  const { settings } = serverConfig;
  const { credentials } = definition;
  const adding = credentialId === null;
  const [host, setHost] = useState("");
  const target = host.trim().toLowerCase() || (definition.publicHost ?? "");
  const credential: SourceControlCredential =
    sourceControlCredentials(settings, definition, m).find(({ id }) => id === credentialId) ??
    hostTokenCredential(settings, definition, credentialId ?? target, m);
  // A token for another host never starts on the public host's reference.
  const [opened] = useState(() => (adding ? EMPTY_DRAFT : credentialDraft(credential)));
  const [entered, setEntered] = useState(opened);
  const [problem, setProblem] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const [open, setOpen] = useState(true);
  // An existing reference stays editable; picking a secret provider is not offered here.
  const { saved } = credential;
  const sources = isSecretReference(saved)
    ? settingSecretSources(serverConfig, saved, m).filter(({ id }) => id === saved.provider)
    : [];
  const draft = offeredCredentialDraft(entered, sources);
  const send = async (patchOf: ReturnType<SourceControlCredential["patch"]>) => {
    setBusy(true);
    setProblem(undefined);
    const result = await queueSettingsSave(
      environmentId,
      (latest) => patchOf(latest ?? settings),
      (patch) => updateSettings({ environmentId, input: { patch } }),
    );
    setBusy(false);
    if (result._tag !== "Success") {
      setProblem(saveFailure(result, m));
      return;
    }
    props.onSaved();
    setOpen(false);
  };
  const save = () => {
    Keyboard.dismiss();
    if (adding && target === "") {
      setProblem(gt`Enter a host.`);
      return;
    }
    // An edit whose source went away is not "nothing typed": Save must not close the form over it.
    const lostEdit = entered !== opened && draft !== entered;
    const settled = settleCredential(credential, draft, sources, adding || lostEdit, m);
    if ("problem" in settled) setProblem(settled.problem);
    else if (settled.patch === null) setOpen(false);
    else void send(settled.patch);
  };
  const changed =
    host !== "" || entered.text !== opened.text || entered.sourceId !== opened.sourceId;
  // GitHub's access text is translated; other forges write their own.
  const access =
    definition.kind === "github"
      ? gt`read and write access to pull requests and contents`
      : credentials?.tokenAccess;
  return (
    <Sheet
      title={adding ? gt`Add token` : credential.label}
      fullHeight
      open={open}
      dismissDisabled={busy}
      onCloseRequest={
        changed
          ? () =>
              Dialog.alert(gt`Discard changes?`, gt`Your unsaved changes will be lost.`, [
                { text: gt`Keep editing`, style: "cancel" },
                {
                  text: gt`Discard changes`,
                  style: "destructive",
                  onPress: () => setOpen(false),
                },
              ])
          : undefined
      }
      confirm={{ label: gt`Save`, loading: busy, onPress: save }}
      onClose={props.onClose}
    >
      <SheetFormScrollView>
        {adding ? (
          <ListSection>
            <ListInputRow
              label={gt({ context: "source control host name field" })`Host`}
              value={host}
              placeholder={definition.publicHost ?? "git.example.com"}
              keyboard="url"
              disabled={busy}
              onChangeText={(next) => {
                setHost(next);
                setProblem(undefined);
              }}
            />
          </ListSection>
        ) : null}
        <SecretValueSections
          setting={{
            ...credential,
            description: access === undefined ? credential.description : gt`Give it ${{ access }}.`,
          }}
          draft={draft}
          sources={sources}
          problem={problem}
          saving={busy}
          onChange={(next) => {
            setEntered(next);
            setProblem(undefined);
          }}
        />
        {credentials || (!adding && isCredentialSet(credential)) ? (
          <ListSection separated>
            {credentials && target !== "" ? (
              <ListActionRow
                icon="arrow.up.right"
                label={gt`Create a token`}
                onPress={() =>
                  void tryOpenExternalUrl(
                    credentials.newTokenUrl(credentialId ?? target),
                    "provider-auth",
                  )
                }
              />
            ) : null}
            {!adding && isCredentialSet(credential) ? (
              <ListActionRow
                icon="trash"
                tone="danger"
                label={gt({ context: "verb, removes a saved token" })`Remove`}
                disabled={busy}
                onPress={() =>
                  Dialog.confirm({
                    title: gt`Remove ${{ credential: credential.label }} from ${{ environment: environment.label }}?`,
                    message: gt`To use it again, you have to enter it again.`,
                    confirmText: gt({ context: "verb, removes a saved token" })`Remove`,
                    destructive: true,
                    onConfirm: () => void send(credential.patch("")),
                  })
                }
              />
            ) : null}
          </ListSection>
        ) : null}
      </SheetFormScrollView>
    </Sheet>
  );
}
